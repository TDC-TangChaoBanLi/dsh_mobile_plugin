#!/usr/bin/env node
/**
 * DSH Mobile helper: a small, dependency-free, read-only HTTP service that
 * outlives the DSH process. It exposes machine/instance status, the current
 * token URLs, an event feed, and permanent-link redirects. It never starts or
 * controls DSH and has no remote write endpoint.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appendJsonLine, nowIso, randomId, readJson, writeJsonAtomic } from '../src/util.js'

const VERSION = process.env.DSH_MOBILE_HELPER_VERSION || '0.1.0'
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

function parseArgs(argv) {
  const result = { stateDir: process.env.DSH_MOBILE_STATE_DIR, port: Number(process.env.DSH_MOBILE_HELPER_PORT || 0) }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-dir') result.stateDir = argv[++index]
    else if (argv[index] === '--port') result.port = Number(argv[++index])
  }
  if (!result.stateDir) throw new Error('helper requires --state-dir')
  return result
}

/**
 * 绑定一个 HTTP 服务并在监听成功后返回。
 * @param server - 要绑定的 http.Server。
 * @param port - 首选 TCP 端口；传 0 表示由操作系统选择。
 * @param host - 要绑定的回环地址。
 * @returns 绑定失败时以原始错误拒绝的 Promise。
 */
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

/**
 * 公布进程号和实际监听端口，使 DSH 的守护逻辑在端口自动回退后仍能检查
 * 正确的端口。
 */
async function publishHelperState(stateDir, { port, startedAt }) {
  await writeJsonAtomic(join(stateDir, 'helper.json'), {
    v: 1,
    pid: process.pid,
    port,
    version: VERSION,
    startedAt,
  })
}

/** 仅在记录仍属于当前进程时删除它，避免误删其他 helper 的记录。 */
async function clearPublishedHelperState(stateDir) {
  const path = join(stateDir, 'helper.json')
  try {
    const current = await readJson(path)
    if (current?.pid === process.pid) await fs.rm(path, { force: true })
  } catch {
    // No published state, or it already belongs to another process.
  }
}

function safeEqual(actual, expected) {
  const left = Buffer.from(String(actual ?? ''))
  const right = Buffer.from(String(expected ?? ''))
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

function bearer(req) {
  const header = String(req.headers.authorization ?? '')
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : null
}

/**
 * 机器密钥：优先使用网关专用头，保留 Bearer 兼容本地直连。
 * 网关的 Basic Auth 会占用 Authorization，所以通过 Caddy 时必须用专用头。
 */
function machineSecret(req) {
  const custom = String(req.headers['x-dsh-mobile-secret'] ?? '').trim()
  return custom || bearer(req)
}

/** 规范化 helper 的公开基础路径；空字符串表示挂在根路径。 */
function normalizeBasePath(value) {
  let text = String(value ?? '').trim()
  if (!text || text === '/') return ''
  if (!text.startsWith('/')) text = `/${text}`
  text = text.replace(/\/+$/, '')
  if (text.split('/').some((segment) => segment === '.' || segment === '..')) return ''
  return text
}

/** 去掉配置里的公开 basePath，得到 helper 内部路径。 */
function stripBasePath(pathname, config) {
  const base = normalizeBasePath(config?.settings?.helperBasePath)
  if (!base) return pathname
  if (pathname === base) return '/'
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length) || '/'
  return pathname
}

function schemeOf(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
  if (forwarded === 'https' || forwarded === 'http') return forwarded
  return req.socket.encrypted ? 'https' : 'http'
}

function originOf(req, fallbackPort) {
  const host = String(req.headers.host ?? `127.0.0.1:${fallbackPort}`)
  return `${schemeOf(req)}://${host}`
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(text)
}

function tcpAlive(port, timeout = 800) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0) return resolve(false)
    const socket = connect({ host: '127.0.0.1', port })
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeout, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function readEvents(path, since, limit = 200) {
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch {
    return []
  }
  const threshold = since ? Date.parse(since) : Number.NEGATIVE_INFINITY
  const events = []
  for (const line of text.split('\n')) {
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (!event || typeof event !== 'object' || !event.at) continue
    const at = Date.parse(event.at)
    if (Number.isFinite(threshold) && Number.isFinite(at) && at <= threshold) continue
    events.push(event)
  }
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)))
  return events.slice(0, limit)
}

export async function createHelper(options) {
  const stateDir = options.stateDir
  const logger = options.logger ?? console
  const configPath = join(stateDir, 'config.json')
  const instancesDir = join(stateDir, 'instances')
  const eventsPath = join(stateDir, 'events.jsonl')
  const subscribers = new Set()
  const onlineState = new Map()
  const observed = new Set()
  let tailOffset = 0
  let watching = false
  let refreshTimer = null

  async function readConfig() {
    try {
      return await readJson(configPath)
    } catch {
      return null
    }
  }

  async function readInstances(config) {
    let names = []
    try {
      names = await fs.readdir(instancesDir)
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const record = await readJson(join(instancesDir, name))
        if (!record || typeof record !== 'object' || !record.id) continue
        const online = record.state !== 'stopped' && await tcpAlive(record.dshPort)
        records.push({
          id: record.id,
          name: config?.instanceNames?.[record.id] ?? record.name ?? record.id,
          online,
          activeSessions: Number(record.sessions?.activeSessions ?? 0),
          liveSessions: Number(record.sessions?.liveSessions ?? 0),
          lastActivityAt: record.sessions?.lastActivityAt ?? null,
          dshPort: record.dshPort ?? null,
          path: record.path ?? null,
          httpsPort: record.httpsPort ?? null,
          accessUrl: record.accessUrl ?? null,
          accessError: record.accessError ?? null,
          routes: record.routes && typeof record.routes === 'object' ? record.routes : {},
          primaryRouteId: record.primaryRouteId ?? null,
          helperBase: record.helperBase ?? null,
          tailnetHost: record.tailnetHost ?? null,
          state: record.state ?? 'unknown',
        })
      } catch {
        // Skip a record being rewritten.
      }
    }
    records.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    return records
  }

  async function noteTransitions(records) {
    let changed = false
    for (const record of records) {
      const previous = onlineState.get(record.id)
      onlineState.set(record.id, record.online)
      if (!observed.has(record.id)) {
        observed.add(record.id)
        continue
      }
      if (previous === record.online) continue
      await appendJsonLine(eventsPath, {
        v: 1,
        id: randomId(),
        at: nowIso(),
        type: record.online ? 'instance.online' : 'instance.offline',
        instanceId: record.id,
        instanceName: record.name,
        reason: record.online ? 'online' : 'offline',
        sessionId: null,
      }).catch(() => {})
      changed = true
    }
    return changed
  }

  function routeCatalog(config, records, req) {
    const configured = Array.isArray(config?.settings?.routes) ? config.settings.routes : []
    const byId = new Map(configured.map((route) => [route.id, route]))
    const found = new Map()
    for (const record of records) {
      for (const [routeId, value] of Object.entries(record.routes ?? {})) {
        if (!value || typeof value !== 'object' || !value.origin) continue
        if (!found.has(routeId)) found.set(routeId, value.origin)
      }
    }
    const fallbackOrigin = originOf(req, options.actualPort)
    const basePath = normalizeBasePath(config?.settings?.helperBasePath)
    const primaryId = config?.settings?.primaryRouteId ?? null
    const routes = []
    for (const [routeId, origin] of found) {
      const meta = byId.get(routeId) ?? {}
      const provider = String(meta.provider ?? routeId)
      routes.push({
        id: routeId,
        provider,
        label: String(meta.label ?? routeId),
        helperBase: `${origin}${basePath}`,
        public: meta.kind !== 'tailscale' || provider === 'tailscale-funnel',
        sse: provider !== 'trycloudflare',
        primary: routeId === primaryId,
      })
    }
    if (routes.length === 0) {
      routes.push({
        id: primaryId ?? 'current',
        provider: 'unknown',
        label: '当前入口',
        helperBase: `${fallbackOrigin}${basePath}`,
        public: true,
        sse: true,
        primary: true,
      })
    }
    if (!routes.some((route) => route.primary)) routes[0].primary = true
    return { routes, basePath, secret: config?.secret ?? '' }
  }

  async function buildStatus(req) {
    const config = await readConfig()
    const records = await readInstances(config)
    await noteTransitions(records)
    const catalog = routeCatalog(config, records, req)
    const helperVersion = VERSION
    const primaryRoute = catalog.routes.find((route) => route.primary) ?? catalog.routes[0]
    const permanentFor = (base, instanceId = null) => `${base}/${catalog.secret}/${instanceId ? `i/${encodeURIComponent(instanceId)}` : ''}`
    return {
      v: 1,
      serverTime: nowIso(),
      machine: {
        id: config?.machineId ?? null,
        label: config?.label ?? null,
        tailnetHost: records.find((record) => record.tailnetHost)?.tailnetHost ?? null,
        helperVersion,
        gateway: {
          required: true,
          basicAuth: true,
          basePath: catalog.basePath,
        },
        routes: catalog.routes.map((route) => ({
          ...route,
          permanentUrl: permanentFor(route.helperBase),
        })),
      },
      instances: records.map((record) => {
        const routeLinks = catalog.routes.map((route) => {
          const value = record.routes?.[route.id] ?? null
          return {
            routeId: route.id,
            provider: route.provider,
            label: route.label,
            origin: value?.origin ?? null,
            accessUrl: value?.accessUrl ?? null,
            permanentUrl: permanentFor(route.helperBase, record.id),
            error: value?.error ?? (value ? null : 'route-origin-missing'),
          }
        })
        const primary = routeLinks.find((item) => item.routeId === primaryRoute.id) ?? routeLinks[0]
        return {
          id: record.id,
          name: record.name,
          online: record.online,
          activeSessions: record.activeSessions,
          liveSessions: record.liveSessions,
          lastActivityAt: record.lastActivityAt,
          dshPort: record.dshPort,
          path: record.path,
          httpsPort: record.httpsPort,
          serveState: primary?.accessUrl ? 'ready' : 'pending',
          accessUrl: primary?.accessUrl ?? record.accessUrl ?? null,
          permanentUrl: primary?.permanentUrl ?? null,
          routes: routeLinks,
          error: record.accessError,
        }
      }),
      permanentUrl: permanentFor(primaryRoute.helperBase),
      counts: {
        instances: records.length,
        online: records.filter((record) => record.online).length,
        activeSessions: records.reduce((sum, record) => sum + record.activeSessions, 0),
      },
    }
  }

  function requireAuth(req, res, config) {
    const secret = config?.secret
    if (!secret) {
      sendJson(res, 503, { v: 1, error: { code: 'unavailable', message: 'helper has no machine configuration' } })
      return false
    }
    if (!safeEqual(machineSecret(req), secret)) {
      sendJson(res, 401, { v: 1, error: { code: 'unauthorized', message: 'missing or invalid machine secret' } })
      return false
    }
    return true
  }

  function broadcast(payload) {
    const line = `id: ${payload.id ?? ''}\nevent: dsh\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of subscribers) {
      try {
        res.write(line)
      } catch {
        subscribers.delete(res)
      }
    }
  }

  async function startWatching() {
    if (watching) return
    watching = true
    try {
      tailOffset = (await fs.stat(eventsPath)).size
    } catch {
      tailOffset = 0
    }
    const tick = async () => {
      let size = 0
      try {
        size = (await fs.stat(eventsPath)).size
      } catch {
        tailOffset = 0
        return
      }
      if (size < tailOffset) tailOffset = 0
      if (size === tailOffset) return
      let text = ''
      try {
        const handle = await fs.open(eventsPath, 'r')
        try {
          const length = size - tailOffset
          const buffer = Buffer.alloc(length)
          await handle.read(buffer, 0, length, tailOffset)
          text = buffer.toString('utf8')
        } finally {
          await handle.close()
        }
      } catch {
        return
      }
      tailOffset = size
      for (const line of text.split('\n')) {
        if (!line) continue
        try {
          const event = JSON.parse(line)
          if (event && event.id) broadcast(event)
        } catch {
          // Ignore a partial last line.
        }
      }
    }
    const timer = setInterval(() => {
      tick().catch(() => {})
    }, 500)
    timer.unref?.()
    if (refreshTimer === null) {
      refreshTimer = setInterval(async () => {
        if (subscribers.size === 0) return
        const config = await readConfig()
        const records = await readInstances(config)
        await noteTransitions(records)
      }, 10000)
      refreshTimer.unref?.()
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const config = await readConfig()
    const pathname = stripBasePath(url.pathname, config)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (pathname === '/healthz') {
      sendJson(res, 200, { ok: true, v: 1, version: VERSION })
      return
    }
    if (pathname === '/') {
      sendText(res, 200, 'DSH Mobile helper is running.\nOpen the permanent link from the DSH plugin card.\n')
      return
    }
    if (pathname === '/v1/status') {
      const config = await readConfig()
      if (!requireAuth(req, res, config)) return
      sendJson(res, 200, await buildStatus(req))
      return
    }
    if (pathname.startsWith('/v1/instances/') && pathname.endsWith('/token')) {
      const config = await readConfig()
      if (!requireAuth(req, res, config)) return
      const id = decodeURIComponent(pathname.slice('/v1/instances/'.length, -'/token'.length))
      const records = await readInstances(config)
      const record = records.find((item) => item.id === id)
      if (!record) {
        sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown instance' } })
        return
      }
      const wanted = url.searchParams.get('route')
      if (wanted && !record.routes?.[wanted]) {
        sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown route' } })
        return
      }
      const primaryId = record.primaryRouteId ?? config?.settings?.primaryRouteId ?? null
      const selected = wanted
        ? record.routes?.[wanted]
        : record.routes?.[primaryId] ?? Object.values(record.routes ?? {})[0] ?? null
      const tokenUrl = selected?.accessUrl ?? record.accessUrl
      if (!tokenUrl) {
        sendJson(res, 503, { v: 1, error: { code: 'unavailable', message: 'instance has no current token URL' } })
        return
      }
      sendJson(res, 200, { v: 1, url: tokenUrl, route: wanted ?? primaryId ?? null })
      return
    }
    if (pathname === '/v1/events') {
      const config = await readConfig()
      if (!requireAuth(req, res, config)) return
      const records = await readInstances(config)
      await noteTransitions(records)
      const since = url.searchParams.get('since')
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200))
      sendJson(res, 200, { v: 1, serverTime: nowIso(), events: await readEvents(eventsPath, since, limit) })
      return
    }
    if (pathname === '/v1/stream') {
      const config = await readConfig()
      if (!requireAuth(req, res, config)) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(`retry: 3000\n\nevent: hello\ndata: ${JSON.stringify({ v: 1, serverTime: nowIso() })}\n\n`)
      const since = url.searchParams.get('since') ?? req.headers['last-event-id'] ?? null
      const replay = await readEvents(eventsPath, since, 200)
      for (const event of replay) {
        res.write(`id: ${event.id ?? ''}\nevent: dsh\ndata: ${JSON.stringify(event)}\n\n`)
      }
      subscribers.add(res)
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          clearInterval(heartbeat)
          subscribers.delete(res)
        }
      }, 15000)
      heartbeat.unref?.()
      req.on('close', () => {
        clearInterval(heartbeat)
        subscribers.delete(res)
      })
      await startWatching()
      return
    }
    const permanent = pathname.match(/^\/(?:p\/)?([A-Za-z0-9_-]{20,})(?:\/i\/([^/]+))?\/?$/)
    if (permanent) {
      if (!config || !safeEqual(permanent[1], config.secret)) {
        sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown link' } })
        return
      }
      const records = await readInstances(config)
      const wanted = permanent[2] ? decodeURIComponent(permanent[2]) : null
      const record = wanted
        ? records.find((item) => item.id === wanted)
        : records.find((item) => item.id === config.defaultInstanceId)
          ?? records.find((item) => item.online)
          ?? records[0]
      if (!record) {
        sendText(res, 503, 'No DSH instance is registered on this machine.\n', {
          'referrer-policy': 'no-referrer',
        })
        return
      }
      const requestOrigin = originOf(req, options.actualPort)
      const routeLinks = Object.values(record.routes ?? {}).filter((value) => value && value.accessUrl)
      const selected = routeLinks.find((value) => value.origin === requestOrigin)
        ?? record.routes?.[config?.settings?.primaryRouteId]
        ?? routeLinks[0]
        ?? null
      const target = selected?.accessUrl ?? record.accessUrl
      if (!target) {
        sendText(res, 503, 'This DSH instance has no current token URL yet.\n', {
          'referrer-policy': 'no-referrer',
        })
        return
      }
      res.writeHead(302, {
        location: target,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end()
      return
    }
    sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown path' } })
  })

  server.keepAliveTimeout = 5000
  const host = options.host ?? '127.0.0.1'
  const preferredPort = Number.isInteger(options.port) && options.port > 0 ? options.port : 0
  try {
    await listen(server, preferredPort, host)
  } catch (error) {
    if (!preferredPort || error?.code !== 'EADDRINUSE') throw error
    // 首选端口在规划与实际绑定之间被其他 DSH 实例或进程占用，
    // 改由操作系统选择一个空闲端口。
    logger.warn?.(`[dsh-mobile-helper] port ${preferredPort} is already in use; selecting a free port`)
    await listen(server, 0, host)
  }
  const address = server.address()
  options.actualPort = typeof address === 'object' && address ? address.port : options.port
  const startedAt = nowIso()
  await publishHelperState(stateDir, { port: options.actualPort, startedAt })
  await appendJsonLine(eventsPath, {
    v: 1,
    id: randomId(),
    at: nowIso(),
    type: 'helper.started',
    instanceId: null,
    instanceName: null,
    reason: 'started',
    sessionId: null,
  }).catch(() => {})

  return {
    server,
    port: options.actualPort,
    stateDir,
    close: async () => {
      for (const res of subscribers) {
        try {
          res.end()
        } catch {
          // Ignore a closed subscriber.
        }
      }
      subscribers.clear()
      if (refreshTimer) clearInterval(refreshTimer)
      await new Promise((resolve) => server.close(resolve))
      await clearPublishedHelperState(stateDir)
    },
    status: () => buildStatus({ headers: {}, socket: {} }),
    readEvents: (since, limit) => readEvents(eventsPath, since, limit),
    hash: createHash('sha256').update(stateDir).digest('hex').slice(0, 12),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const helper = await createHelper({ stateDir: args.stateDir, port: args.port || 0 })
  // eslint-disable-next-line no-console
  console.log(`[dsh-mobile-helper] listening on 127.0.0.1:${helper.port} for ${args.stateDir}`)
  const shutdown = async () => {
    await helper.close()
    process.exit(0)
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch((error) => {
    console.error(`[dsh-mobile-helper] ${String(error?.stack ?? error)}`)
    process.exit(1)
  })
}
