#!/usr/bin/env node
/**
 * 文件作用：插件内置的单端口网关进程，同时内置只读 helper。
 *
 * 它只监听回环地址，负责 Basic Auth、Host 校验、限流/锁定/熔断、/dsh/vN 路径
 * 转发、/dsh/p helper 接口、WebSocket 和 SSE。配置来自状态目录的 gateway.json，
 * 由插件写入；本进程不提供任何写接口，也不记录访问日志。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fs, realpathSync } from 'node:fs'
import { createServer as createHttpServer, request as createHttpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_GATEWAY_LISTEN,
  GATEWAY_CONFIG_VERSION,
  GATEWAY_VERSION,
  HELPER_BASE_PATH,
} from '../src/constants.js'
import { createHelperApp } from '../src/helper-app.js'
import { isProcessAlive } from '../src/liveness.js'
import { verifyPassword } from '../src/password.js'
import {
  createSecurityGuard,
  hostnameFromAuthority,
  isLoopbackHostname,
  normalizeGatewaySecurity,
} from '../src/security.js'
import { appendJsonLine, nowIso, randomId, redactSecrets, writeJsonAtomic } from '../src/util.js'

const VERSION = process.env.DSH_MOBILE_GATEWAY_VERSION || GATEWAY_VERSION
const CONFIG_CACHE_MS = 500
const AUTH_CACHE_MS = 10 * 60 * 1000
const AUTH_CACHE_MAX = 256
const STATUS_INTERVAL_MS = 2000
const HEALTH_PATH = '/__dsh_gateway/healthz'
const MAX_HEADER_BYTES = 16 * 1024
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
const PROXY_MARKER_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'cf-connecting-ip',
  'cf-ray',
  'x-real-ip',
  'forwarded',
]

function parseArgs(argv) {
  const result = { stateDir: process.env.DSH_MOBILE_STATE_DIR }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-dir') result.stateDir = argv[++index]
  }
  if (!result.stateDir) throw new Error('gateway requires --state-dir')
  return result
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function splitListen(value) {
  const match = String(value ?? '').match(/^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/)
  if (!match) return { host: '127.0.0.1', port: Number(DEFAULT_GATEWAY_LISTEN.split(':').pop()) }
  return { host: match[1], port: Number(match[2]) }
}

function routeTarget(config, pathname) {
  if (pathname === HELPER_BASE_PATH) return { kind: 'helper', redirect: `${HELPER_BASE_PATH}/` }
  if (pathname.startsWith(`${HELPER_BASE_PATH}/`)) return { kind: 'helper' }
  for (const [instancePath, port] of Object.entries(config?.targets?.instances ?? {})) {
    const base = `/dsh/${instancePath}`
    if (pathname === base) return { kind: 'instance', redirect: `${base}/` }
    if (pathname.startsWith(`${base}/`)) {
      return { kind: 'instance', port: Number(port), stripPrefix: base }
    }
  }
  return null
}

function bearerOrBasic(req) {
  const header = String(req.headers.authorization ?? '')
  const match = header.match(/^Basic\s+(.+)$/i)
  if (!match) return null
  let decoded
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8')
  } catch {
    return null
  }
  const at = decoded.indexOf(':')
  if (at < 0) return null
  return { user: decoded.slice(0, at), password: decoded.slice(at + 1), header }
}

/** 判断请求是否带有隧道代理头；用于阻止公网伪造回环 Host。 */
function looksProxied(req) {
  return PROXY_MARKER_HEADERS.some((name) => {
    const value = req.headers?.[name]
    return value !== undefined && String(value).length > 0
  })
}

/** 解析请求目标；失败返回 null，调用方返回 400。 */
function requestUrl(req, maxUrlBytes) {
  const raw = String(req.url ?? '')
  if (raw.length > maxUrlBytes) return { error: 414 }
  const host = String(req.headers.host ?? '')
  if (!host || host.length > 1024) return null
  const hostname = hostnameFromAuthority(host)
  if (!hostname) return null
  let url
  try {
    url = new URL(raw, `http://${host}`)
  } catch {
    return null
  }
  if (url.hostname.toLowerCase() !== hostname) return null
  return url
}

/** 判断 Host 是否在允许列表内；回环 Host 只能来自非代理连接。 */
function hostAllowed(url, config, req) {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (isLoopbackHostname(hostname)) return !looksProxied(req)
  if (!Array.isArray(config?.hosts)) return true
  if (config.hosts.length === 0) return false
  return config.hosts.some((item) => String(item ?? '').toLowerCase().replace(/\.$/, '') === hostname)
}

/**
 * 创建网关 HTTP 服务；导出供测试直接使用。
 *
 * @param options.stateDir 状态目录。
 * @param options.logger 可选日志器。
 * @returns 网关句柄，包含 server、helper、readConfig 和 close。
 */
export async function createGateway(options) {
  const stateDir = options.stateDir
  const configPath = join(stateDir, 'gateway.json')
  const statusPath = join(stateDir, 'gateway-status.json')
  const eventsPath = join(stateDir, 'events.jsonl')
  const logger = options.logger ?? console
  const helper = createHelperApp({ stateDir, logger, version: VERSION })
  const authCacheKey = randomBytes(32)
  const authCache = new Map()
  const authInFlight = new Map()
  const sockets = new Set()
  let config = null
  let configAt = 0
  let authFingerprint = null
  let securityFingerprint = null
  let machineId = null
  let machineIdAt = 0
  let server = null
  let statusTimer = null
  let statusWarned = false
  let closed = false

  const guard = createSecurityGuard({
    onEvent: (event) => {
      void appendSecurityEvent(event)
    },
  })

  async function readConfig(force = false) {
    if (!force && config && Date.now() - configAt < CONFIG_CACHE_MS) return config
    try {
      config = JSON.parse(await fs.readFile(configPath, 'utf8'))
    } catch {
      config = null
    }
    configAt = Date.now()

    const nextFingerprint = config?.auth
      ? `${config.auth.user}:${config.auth.salt}:${config.auth.hash}:${config.auth.iterations}:${config.auth.keyLength}`
      : null
    const hadAuth = authFingerprint !== null
    if (nextFingerprint !== authFingerprint) {
      authFingerprint = nextFingerprint
      authCache.clear()
      authInFlight.clear()
      guard.reset()
      if (hadAuth) closeClients()
    }

    const security = normalizeGatewaySecurity(config?.security)
    const nextSecurityFingerprint = JSON.stringify(security)
    if (nextSecurityFingerprint !== securityFingerprint) {
      securityFingerprint = nextSecurityFingerprint
      guard.configure(security)
      helper.setMaxSubscribers?.(security.maxStreams)
      applyServerLimits(security)
    }
    return config
  }

  /** 把安全上限应用到 Node HTTP 服务。 */
  function applyServerLimits(security) {
    if (!server) return
    server.maxConnections = security.maxConnections
    server.maxHeadersCount = 100
    server.headersTimeout = 10000
    server.requestTimeout = 30000
    server.keepAliveTimeout = 5000
  }

  /** 密码或认证配置变化时关闭所有现有连接，强制重新认证。 */
  function closeClients() {
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    sockets.clear()
  }

  /** 读取机器标识；旧 gateway.json 没有该字段时回退到 config.json。 */
  async function currentMachineId() {
    if (config?.machineId) return config.machineId
    if (machineId && Date.now() - machineIdAt < 60000) return machineId
    try {
      const machine = JSON.parse(await fs.readFile(join(stateDir, 'config.json'), 'utf8'))
      machineId = String(machine?.machineId ?? '') || null
    } catch {
      machineId = null
    }
    machineIdAt = Date.now()
    return machineId
  }

  /** 把安全事件追加到 events.jsonl，供 helper 广播和 App 通知。 */
  async function appendSecurityEvent(event) {
    if (closed) return
    const detail = event.detail && typeof event.detail === 'object' ? event.detail : {}
    try {
      await appendJsonLine(eventsPath, {
        v: 1,
        id: randomId(),
        at: event.at ?? nowIso(),
        type: event.type,
        machineId: await currentMachineId(),
        instanceId: null,
        instanceName: null,
        sessionId: null,
        reason: detail.reason ?? null,
        toolName: null,
        detail: JSON.stringify(detail),
      })
      void writeStatus()
    } catch (error) {
      logger.warn?.(`[dsh-mobile-gateway] security event failed: ${redactSecrets(error?.message ?? error)}`)
    }
  }

  /** 周期性写安全状态文件；不包含凭据、IP 或密码。 */
  async function writeStatus() {
    try {
      await writeJsonAtomic(statusPath, {
        v: 1,
        at: nowIso(),
        version: VERSION,
        security: guard.snapshot(),
      })
      statusWarned = false
    } catch (error) {
      if (!statusWarned) {
        statusWarned = true
        logger.warn?.(`[dsh-mobile-gateway] status write failed: ${redactSecrets(error?.message ?? error)}`)
      }
    }
  }

  function authRecord(current) {
    const auth = current?.auth
    if (!auth?.user || !auth?.salt || !auth?.hash) return null
    return auth
  }

  function cacheKey(header) {
    return createHmac('sha256', authCacheKey).update(header).digest('hex')
  }

  async function allowed(req) {
    const current = await readConfig()
    const record = authRecord(current)
    if (!record) return { ok: false, reason: 'missing' }
    const parsed = bearerOrBasic(req)
    if (!parsed) return { ok: false, reason: 'no-credentials' }
    const source = guard.sourceKey(req)
    if (!safeEqual(parsed.user, record.user)) {
      // 错误用户名不可能猜中密码；只计入扫描告警，不触发全局锁定，避免扫描器误锁。
      guard.noteOutcome('unauthenticated')
      return { ok: false, reason: 'challenge' }
    }
    const fingerprint = authFingerprint
    const key = cacheKey(`${fingerprint}\u0000${parsed.header}`)
    const cached = authCache.get(key)
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
      guard.noteAuthSuccess(source)
      return { ok: true }
    }
    if (cached) authCache.delete(key)

    const lockRemaining = guard.lockRemaining(source)
    if (lockRemaining > 0) {
      return { ok: false, reason: 'locked', retryAfter: Math.max(1, Math.ceil(lockRemaining / 1000)) }
    }

    let promise = authInFlight.get(key)
    if (!promise) {
      if (!guard.beginAuth()) return { ok: false, reason: 'busy', retryAfter: 1 }
      promise = verifyPassword(record, parsed.password)
        .then((valid) => {
          if (valid) {
            if (authFingerprint !== fingerprint) return false
            if (authCache.size >= AUTH_CACHE_MAX) {
              const oldest = authCache.keys().next().value
              if (oldest !== undefined) authCache.delete(oldest)
            }
            authCache.set(key, { fingerprint, expiresAt: Date.now() + AUTH_CACHE_MS })
            guard.noteAuthSuccess(source)
          } else if (authFingerprint === fingerprint) {
            guard.noteAuthFailure(source)
          }
          return valid
        })
        .finally(() => {
          authInFlight.delete(key)
          guard.endAuth()
        })
      authInFlight.set(key, promise)
    }
    const valid = await promise
    if (valid) return { ok: true }
    const remaining = guard.lockRemaining(source)
    if (remaining > 0) {
      return { ok: false, reason: 'locked', retryAfter: Math.max(1, Math.ceil(remaining / 1000)) }
    }
    return { ok: false, reason: 'challenge' }
  }

  function sendAuthRequired(res) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="DSH Mobile", charset="UTF-8"',
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    })
    res.end('authentication required\n')
  }

  function sendJson(res, status, value, headers = {}) {
    const body = JSON.stringify(value)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    })
    res.end(body)
  }

  function sendRejected(res, admission) {
    const headers = {}
    if (admission.retryAfter) headers['retry-after'] = String(admission.retryAfter)
    sendJson(res, admission.status, {
      v: 1,
      error: admission.reason === 'rate' ? 'too many requests' : 'temporarily unavailable',
    }, headers)
  }

  function upstreamHeaders(req, keepSecret, upgrade = false) {
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) && !(upgrade && (lower === 'connection' || lower === 'upgrade'))) continue
      if (lower === 'authorization') continue
      if (lower === 'x-dsh-mobile-secret' && !keepSecret) continue
      if (lower === 'x-dsh-mobile-via-gateway') continue
      headers[name] = value
    }
    headers.host = req.headers.host || ''
    headers['x-dsh-mobile-via-gateway'] = '1'
    return headers
  }

  function forwardedPath(url, stripPrefix) {
    let path = `${url.pathname}${url.search}` || '/'
    if (stripPrefix && path.startsWith(stripPrefix)) {
      path = path.slice(stripPrefix.length) || '/'
      if (!path.startsWith('/')) path = `/${path}`
    }
    return path
  }

  function proxyHttp(req, res, target, stripPrefix, url) {
    if (!Number.isInteger(target) || target <= 0) {
      sendJson(res, 503, { v: 1, error: 'target is not available' })
      return
    }
    const headers = upstreamHeaders(req, false)
    const upstream = createHttpRequest({
      host: '127.0.0.1',
      port: target,
      method: req.method,
      path: forwardedPath(url, stripPrefix),
      headers,
    }, (up) => {
      try {
        const responseHeaders = {}
        for (const [name, value] of Object.entries(up.headers)) {
          if (HOP_BY_HOP.has(name.toLowerCase())) continue
          responseHeaders[name] = value
        }
        res.writeHead(up.statusCode || 502, responseHeaders)
        up.pipe(res)
      } catch (error) {
        up.destroy()
        res.destroy(error)
      }
    })
    upstream.on('error', (error) => {
      if (!res.headersSent) sendJson(res, 502, { v: 1, error: 'upstream unavailable' })
      else res.destroy(error)
    })
    const declared = Number(req.headers['content-length'])
    const limit = guard.limits().maxBodyBytes
    if (Number.isFinite(declared) && declared > limit) {
      upstream.destroy()
      sendJson(res, 413, { v: 1, error: 'request body is too large' }, { connection: 'close' })
      res.once('finish', () => req.destroy())
      return
    }
    let received = 0
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length
        if (received > limit) {
          const error = new Error('request body is too large')
          error.code = 'too-large'
          callback(error)
          return
        }
        callback(null, chunk)
      },
    })
    limiter.on('error', () => {
      upstream.destroy()
      if (!res.headersSent) {
        sendJson(res, 413, { v: 1, error: 'request body is too large' }, { connection: 'close' })
        res.once('finish', () => req.destroy())
      } else {
        res.destroy()
      }
    })
    req.on('aborted', () => upstream.destroy())
    req.pipe(limiter).pipe(upstream)
  }

  function proxyUpgrade(req, socket, head, target, stripPrefix, url) {
    if (!Number.isInteger(target) || target <= 0) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const upstream = connect(target, '127.0.0.1', () => {
      const headers = upstreamHeaders(req, false, true)
      let raw = `${req.method} ${forwardedPath(url, stripPrefix)} HTTP/1.1\r\n`
      for (const [name, value] of Object.entries(headers)) {
        if (Array.isArray(value)) for (const item of value) raw += `${name}: ${item}\r\n`
        else raw += `${name}: ${value}\r\n`
      }
      raw += '\r\n'
      upstream.write(raw)
      if (head?.length) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  }

  async function handleHelper(req, res) {
    try {
      await helper.handle(req, res)
    } catch (error) {
      logger.warn?.(`[dsh-mobile-gateway] helper request failed: ${redactSecrets(error?.message ?? error)}`)
      if (!res.headersSent) {
        sendJson(res, 500, { v: 1, error: 'helper request failed' })
      } else {
        res.destroy(error)
      }
    }
  }

  server = createHttpServer({ maxHeaderSize: MAX_HEADER_BYTES }, async (req, res) => {
    let admitted = false
    const done = () => {
      if (!admitted) return
      admitted = false
      guard.release()
    }
    try {
      const url = requestUrl(req, guard.limits().maxUrlBytes)
      if (!url) {
        guard.noteOutcome('malformed')
        sendJson(res, 400, { v: 1, error: 'bad request' })
        return
      }
      if (url.error) {
        guard.noteOutcome('malformed')
        sendJson(res, url.error, { v: 1, error: 'request target is too large' })
        return
      }
      const probe = url.pathname === HEALTH_PATH
      const admission = guard.admit(req, { probe })
      if (!admission.ok) {
        sendRejected(res, admission)
        return
      }
      admitted = true
      res.once('finish', done)
      res.once('close', done)

      const current = await readConfig()
      if (!hostAllowed(url, current, req)) {
        guard.noteOutcome('hostRejected')
        sendJson(res, 421, { v: 1, error: 'unexpected host' })
        return
      }

      const auth = await allowed(req)
      if (!auth.ok) {
        if (auth.reason === 'missing') {
          sendJson(res, 503, { v: 1, error: 'gateway auth is not configured' })
          return
        }
        if (auth.reason === 'locked' || auth.reason === 'busy') {
          sendRejected(res, { status: 429, retryAfter: auth.retryAfter, reason: 'rate' })
          return
        }
        if (auth.reason === 'no-credentials' && !probe) guard.noteOutcome('unauthenticated')
        sendAuthRequired(res)
        return
      }

      if (probe) {
        sendJson(res, 200, { ok: true, v: 1, version: VERSION })
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST' && req.method !== 'PUT'
        && req.method !== 'PATCH' && req.method !== 'DELETE' && req.method !== 'OPTIONS') {
        guard.noteOutcome('methodRejected')
        res.writeHead(405, { allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' })
        res.end()
        return
      }
      const target = routeTarget(current, url.pathname)
      if (!target) {
        guard.noteOutcome('notFound')
        sendJson(res, 404, { v: 1, error: 'unknown path' })
        return
      }
      if (target.redirect) {
        res.writeHead(308, { location: target.redirect, 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (target.kind === 'helper') {
        await handleHelper(req, res)
        return
      }
      proxyHttp(req, res, target.port, target.stripPrefix ?? null, url)
    } catch (error) {
      logger.warn?.(`[dsh-mobile-gateway] request failed: ${redactSecrets(error?.stack ?? error)}`)
      try {
        if (!res.headersSent) sendJson(res, 500, { v: 1, error: 'gateway request failed' })
        else res.destroy(error)
      } catch {
        res.destroy?.()
      }
    }
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  server.on('clientError', (error, socket) => {
    if (!socket.writable || socket.destroyed) {
      socket.destroy()
      return
    }
    const status = error?.code === 'HPE_HEADER_OVERFLOW'
      ? '431 Request Header Fields Too Large'
      : '400 Bad Request'
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
  })

  server.on('upgrade', async (req, socket, head) => {
    let admitted = false
    try {
      const url = requestUrl(req, guard.limits().maxUrlBytes)
      if (!url || url.error) {
        guard.noteOutcome('malformed')
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      const admission = guard.admit(req)
      if (!admission.ok) {
        if (admission.status === 429) socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n')
        else socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        return
      }
      admitted = true
      const current = await readConfig()
      if (!hostAllowed(url, current, req)) {
        guard.noteOutcome('hostRejected')
        socket.end('HTTP/1.1 421 Misdirected Request\r\n\r\n')
        return
      }
      const auth = await allowed(req)
      if (!auth.ok) {
        if (auth.reason === 'no-credentials') guard.noteOutcome('unauthenticated')
        if (auth.reason === 'locked' || auth.reason === 'busy') {
          socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\n\r\n')
        } else {
          socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="DSH Mobile", charset="UTF-8"\r\n\r\n')
        }
        return
      }
      const target = routeTarget(current, url.pathname)
      if (!target || target.redirect || target.kind === 'helper') {
        guard.noteOutcome('notFound')
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
        return
      }
      if (!guard.acquireStream()) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n')
        return
      }
      socket.once('close', () => guard.releaseStream())
      proxyUpgrade(req, socket, head, target.port, target.stripPrefix ?? null, url)
    } catch (error) {
      logger.warn?.(`[dsh-mobile-gateway] upgrade failed: ${redactSecrets(error?.stack ?? error)}`)
      socket.destroy(error)
    } finally {
      if (admitted) guard.release()
    }
  })

  server.on('drop', () => {
    // 超过 maxConnections 时 Node 会丢弃新连接；这里不记录访问日志。
  })

  const initial = await readConfig(true)
  const listenAt = splitListen(initial?.listen)
  await listen(server, listenAt.port, listenAt.host)
  const startedAt = new Date().toISOString()
  await fs.writeFile(join(stateDir, 'gateway.pid'), JSON.stringify({
    v: 1,
    pid: process.pid,
    port: listenAt.port,
    host: listenAt.host,
    version: VERSION,
    configVersion: GATEWAY_CONFIG_VERSION,
    startedAt,
  }, null, 2), { mode: 0o600 })

  await writeStatus()
  statusTimer = setInterval(() => {
    void writeStatus()
  }, STATUS_INTERVAL_MS)
  statusTimer.unref?.()

  return {
    server,
    helper,
    guard,
    port: listenAt.port,
    host: listenAt.host,
    close: async () => {
      closed = true
      if (statusTimer) clearInterval(statusTimer)
      statusTimer = null
      await writeStatus().catch(() => {})
      // Close SSE subscribers first; server.close() waits for them otherwise.
      await helper.close()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      closeClients()
      try {
        const raw = await fs.readFile(join(stateDir, 'gateway.pid'), 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed?.pid === process.pid) await fs.rm(join(stateDir, 'gateway.pid'), { force: true })
      } catch {
        // already gone
      }
    },
    readConfig,
  }
}

function safeEqual(actual, expected) {
  const left = Buffer.from(String(actual ?? ''))
  const right = Buffer.from(String(expected ?? ''))
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const gateway = await createGateway({ stateDir: args.stateDir })
  console.log(`[dsh-mobile-gateway] listening on ${gateway.host}:${gateway.port} for ${args.stateDir}`)
  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await gateway.close()
    } catch (error) {
      console.error(`[dsh-mobile-gateway] shutdown failed: ${String(error?.message ?? error)}`)
    }
    process.exit(0)
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  // 桌面端父进程退出或关闭私有 IPC 通道时，网关立即结束，避免继续占用
  // 桌面程序的可执行文件并阻塞自动更新安装。
  const parentPid = Number(process.env.DSH_MOBILE_PARENT_PID || 0)
  if (Number.isInteger(parentPid) && parentPid > 0) {
    process.once('disconnect', () => { void shutdown() })
    const parentWatch = setInterval(() => {
      if (!isProcessAlive(parentPid)) void shutdown()
    }, 500)
    parentWatch.unref?.()
  }
}

/** 仅当本文件是被直接执行的入口时启动服务；比较真实路径以兼容符号链接安装。 */
const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (isMain) {
  main().catch((error) => {
    console.error(`[dsh-mobile-gateway] ${String(error?.stack ?? error)}`)
    process.exit(1)
  })
}
