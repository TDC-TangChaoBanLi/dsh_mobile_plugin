#!/usr/bin/env node
/**
 * 文件作用：插件内置的单端口网关进程，同时内置只读 helper。
 *
 * 它只监听回环地址，负责 Basic Auth、/dsh/vN 路径转发、/dsh/p helper 接口、
 * WebSocket 和 SSE。配置来自状态目录的 gateway.json，由插件写入；本进程
 * 不提供任何写接口，也不记录访问日志。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer as createHttpServer, request as createHttpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_GATEWAY_LISTEN,
  GATEWAY_CONFIG_VERSION,
  GATEWAY_VERSION,
  HELPER_BASE_PATH,
} from '../src/constants.js'
import { createHelperApp } from '../src/helper-app.js'
import { verifyPassword } from '../src/password.js'

const VERSION = process.env.DSH_MOBILE_GATEWAY_VERSION || GATEWAY_VERSION
const CONFIG_CACHE_MS = 500
const AUTH_CACHE_MS = 5 * 60 * 1000
const AUTH_CACHE_MAX = 512
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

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

/** 创建网关 HTTP 服务；导出供测试直接使用。 */
export async function createGateway(options) {
  const stateDir = options.stateDir
  const configPath = join(stateDir, 'gateway.json')
  const machineConfigPath = join(stateDir, 'config.json')
  const logger = options.logger ?? console
  const helper = createHelperApp({ stateDir, logger, version: VERSION })
  let config = null
  let configAt = 0
  let machineConfig = null
  let machineConfigAt = 0
  let authFingerprint = null
  const authCache = new Map()

  async function readConfig(force = false) {
    if (!force && config && Date.now() - configAt < CONFIG_CACHE_MS) return config
    try {
      config = JSON.parse(await fs.readFile(configPath, 'utf8'))
    } catch {
      config = null
    }
    configAt = Date.now()
    const nextFingerprint = config?.auth ? `${config.auth.user}:${config.auth.salt}:${config.auth.hash}` : null
    if (nextFingerprint !== authFingerprint) {
      authFingerprint = nextFingerprint
      authCache.clear()
    }
    return config
  }

  async function readMachineConfig(force = false) {
    if (!force && machineConfig && Date.now() - machineConfigAt < CONFIG_CACHE_MS) return machineConfig
    try {
      machineConfig = JSON.parse(await fs.readFile(machineConfigPath, 'utf8'))
    } catch {
      machineConfig = null
    }
    machineConfigAt = Date.now()
    return machineConfig
  }

  function authRecord(current) {
    const auth = current?.auth
    if (!auth?.user || !auth?.salt || !auth?.hash) return null
    return auth
  }

  async function allowed(req) {
    const current = await readConfig()
    const record = authRecord(current)
    if (!record) return { ok: false, reason: 'missing' }
    const parsed = bearerOrBasic(req)
    if (!parsed) return { ok: false, reason: 'challenge' }
    if (!safeEqual(parsed.user, record.user)) return { ok: false, reason: 'challenge' }
    const key = createHash('sha256').update(parsed.header).digest('hex')
    const cached = authCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return { ok: true }
    const valid = await verifyPassword(record, parsed.password)
    if (!valid) return { ok: false, reason: 'challenge' }
    if (authCache.size >= AUTH_CACHE_MAX) authCache.clear()
    authCache.set(key, { expiresAt: Date.now() + AUTH_CACHE_MS })
    return { ok: true }
  }

  function sendAuthRequired(res) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="DSH Mobile"',
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end('authentication required\n')
  }

  function sendJson(res, status, value) {
    const body = JSON.stringify(value)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  function upstreamHeaders(req, keepSecret, upgrade = false) {
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) && !(upgrade && (lower === 'connection' || lower === 'upgrade'))) continue
      if (lower === 'authorization') continue
      if (lower === 'x-dsh-mobile-secret' && !keepSecret) continue
      headers[name] = value
    }
    headers.host = req.headers.host || ''
    return headers
  }

  function proxyHttp(req, res, target, stripPrefix) {
    if (!Number.isInteger(target) || target <= 0) {
      sendJson(res, 503, { v: 1, error: 'target is not available' })
      return
    }
    let path = req.url || '/'
    if (stripPrefix && path.startsWith(stripPrefix)) {
      path = path.slice(stripPrefix.length) || '/'
      if (!path.startsWith('/')) path = `/${path}`
    }
    const headers = upstreamHeaders(req, false)
    const upstream = createHttpRequest({
      host: '127.0.0.1',
      port: target,
      method: req.method,
      path,
      headers,
    }, (up) => {
      const responseHeaders = {}
      for (const [name, value] of Object.entries(up.headers)) {
        if (HOP_BY_HOP.has(name.toLowerCase())) continue
        responseHeaders[name] = value
      }
      res.writeHead(up.statusCode || 502, responseHeaders)
      up.pipe(res)
    })
    upstream.on('error', (error) => {
      if (!res.headersSent) sendJson(res, 502, { v: 1, error: 'upstream unavailable' })
      else res.destroy(error)
    })
    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
  }

  function proxyUpgrade(req, socket, head, target, stripPrefix) {
    if (!Number.isInteger(target) || target <= 0) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    let path = req.url || '/'
    if (stripPrefix && path.startsWith(stripPrefix)) {
      path = path.slice(stripPrefix.length) || '/'
      if (!path.startsWith('/')) path = `/${path}`
    }
    const upstream = connect(target, '127.0.0.1', () => {
      const headers = upstreamHeaders(req, false, true)
      let raw = `${req.method} ${path} HTTP/1.1\r\n`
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
      const machine = await readMachineConfig()
      if (machine?.secret) req.headers['x-dsh-mobile-secret'] = machine.secret
      await helper.handle(req, res)
    } catch (error) {
      logger.warn?.(`[dsh-mobile-gateway] helper request failed: ${String(error?.message ?? error)}`)
      if (!res.headersSent) {
        sendJson(res, 500, { v: 1, error: 'helper request failed' })
      } else {
        res.destroy(error)
      }
    }
  }

  const server = createHttpServer(async (req, res) => {
    const current = await readConfig()
    const auth = await allowed(req)
    if (!auth.ok) {
      if (auth.reason === 'missing') {
        sendJson(res, 503, { v: 1, error: 'gateway auth is not configured' })
      } else {
        sendAuthRequired(res)
      }
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST' && req.method !== 'PUT'
      && req.method !== 'PATCH' && req.method !== 'DELETE' && req.method !== 'OPTIONS') {
      res.writeHead(405, { allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' })
      res.end()
      return
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname === '/__dsh_gateway/healthz') {
      sendJson(res, 200, { ok: true, v: 1, version: VERSION })
      return
    }
    const target = routeTarget(current, url.pathname)
    if (!target) {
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
    proxyHttp(req, res, target.port, target.stripPrefix ?? null)
  })

  server.on('upgrade', async (req, socket, head) => {
    const auth = await allowed(req)
    if (!auth.ok) {
      socket.end(auth.reason === 'missing'
        ? 'HTTP/1.1 503 Service Unavailable\r\n\r\n'
        : 'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="DSH Mobile"\r\n\r\n')
      return
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const target = routeTarget(await readConfig(), url.pathname)
    if (!target || target.redirect || target.kind === 'helper') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    proxyUpgrade(req, socket, head, target.port, target.stripPrefix ?? null)
  })

  server.keepAliveTimeout = 5000
  server.headersTimeout = 10000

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

  return {
    server,
    helper,
    port: listenAt.port,
    host: listenAt.host,
    close: async () => {
      // Close SSE subscribers first; server.close() waits for them otherwise.
      await helper.close()
      await new Promise((resolve) => server.close(resolve))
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
  const shutdown = async () => {
    await gateway.close()
    process.exit(0)
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch((error) => {
    console.error(`[dsh-mobile-gateway] ${String(error?.stack ?? error)}`)
    process.exit(1)
  })
}
