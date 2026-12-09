/**
 * Read-only helper surface. It used to be a standalone process listening on
 * 127.0.0.1:39765; it is now mounted inside the gateway process under /dsh/p.
 * It still has no remote write endpoint: status, current token URLs, SSE events,
 * and permanent-link redirects only.
 */
import { timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { GATEWAY_VERSION, HELPER_BASE_PATH } from './constants.js'
import { isRecordLive } from './liveness.js'
import { appendJsonLine, nowIso, randomId, readJson } from './util.js'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

/**
 * Create the in-process helper application.
 *
 * @param options.stateDir machine state directory (config.json, instances/, events.jsonl).
 * @param options.logger optional logger.
 * @param options.version reported helper version.
 * @returns `{ handle, buildStatus, readEvents, close }`.
 */
export function createHelperApp(options) {
  const stateDir = options.stateDir
  const logger = options.logger ?? console
  const version = options.version ?? GATEWAY_VERSION
  let maxSubscribers = Number.isInteger(options.maxSubscribers) && options.maxSubscribers > 0
    ? options.maxSubscribers
    : 32
  const configPath = join(stateDir, 'config.json')
  const instancesDir = join(stateDir, 'instances')
  const eventsPath = join(stateDir, 'events.jsonl')
  const subscribers = new Set()
  const onlineState = new Map()
  const observed = new Set()
  let tailOffset = 0
  let watching = false
  let secretFingerprint = null
  let refreshTimer = null
  let watchTimer = null

  async function readConfig() {
    try {
      return await readJson(configPath)
    } catch {
      return null
    }
  }

  /**
   * Read instance records and annotate online/pinned state.
   *
   * @param config machine config.
   * @param options.pinnedOnly when true, omit instances the user did not pin.
   */
  async function readInstances(config, { pinnedOnly = true } = {}) {
    let names = []
    try {
      names = await fs.readdir(instancesDir)
    } catch {
      return []
    }
    const pinned = new Set(config?.pinnedInstanceIds ?? [])
    const heartbeatMs = config?.settings?.heartbeatMs ?? 10000
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const record = await readJson(join(instancesDir, name))
        if (!record || typeof record !== 'object' || !record.id) continue
        const isPinned = pinned.has(record.id)
        if (pinnedOnly && !isPinned) continue
        records.push({
          id: record.id,
          name: config?.instanceNames?.[record.id] ?? record.name ?? record.id,
          pinned: isPinned,
          online: isRecordLive(record, { heartbeatMs }),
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
    records.sort((a, b) => {
      const pinnedDelta = Number(b.pinned) - Number(a.pinned)
      if (pinnedDelta) return pinnedDelta
      return String(a.name).localeCompare(String(b.name))
    })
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

  function routeCatalog(config, records, req, fallbackOrigin) {
    const configured = Array.isArray(config?.settings?.routes) ? config.settings.routes : []
    const byId = new Map(configured.map((route) => [route.id, route]))
    const found = new Map()
    for (const record of records) {
      for (const [routeId, value] of Object.entries(record.routes ?? {})) {
        if (!value || typeof value !== 'object' || !value.origin) continue
        if (!found.has(routeId)) found.set(routeId, value.origin)
      }
    }
    const fallback = fallbackOrigin ?? (req ? originOf(req, 0) : 'http://127.0.0.1')
    const routes = []
    for (const [routeId, origin] of found) {
      const meta = byId.get(routeId) ?? {}
      const provider = String(meta.provider ?? routeId)
      routes.push({
        id: routeId,
        provider,
        label: String(meta.label ?? routeId),
        helperBase: `${origin}${HELPER_BASE_PATH}`,
        public: meta.kind !== 'tailscale' || provider === 'tailscale-funnel',
        sse: provider !== 'trycloudflare',
        primary: routeId === config?.settings?.primaryRouteId,
      })
    }
    if (routes.length === 0) {
      routes.push({
        id: config?.settings?.primaryRouteId ?? 'current',
        provider: 'unknown',
        label: '当前入口',
        helperBase: `${fallback}${HELPER_BASE_PATH}`,
        public: true,
        sse: true,
        primary: true,
      })
    }
    if (!routes.some((route) => route.primary)) routes[0].primary = true
    return { routes, basePath: HELPER_BASE_PATH, secret: config?.secret ?? '' }
  }

  async function buildStatus({ req = null, origin = null } = {}) {
    const config = await readConfig()
    const records = await readInstances(config)
    await noteTransitions(records)
    const catalog = routeCatalog(config, records, req, origin)
    const primaryRoute = catalog.routes.find((route) => route.primary) ?? catalog.routes[0]
    const permanentFor = (base, instanceId = null) => `${base}/${catalog.secret}/${instanceId ? `i/${encodeURIComponent(instanceId)}` : ''}`
    return {
      v: 1,
      serverTime: nowIso(),
      machine: {
        id: config?.machineId ?? null,
        label: config?.label ?? null,
        tailnetHost: records.find((record) => record.tailnetHost)?.tailnetHost ?? null,
        helperVersion: version,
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
          pinned: true,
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
      const config = await readConfig()
      const nextSecret = config?.secret ?? null
      if (secretFingerprint !== null && nextSecret !== secretFingerprint) {
        closeSubscribers()
      }
      secretFingerprint = nextSecret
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
      const pinned = new Set(config?.pinnedInstanceIds ?? [])
      for (const line of text.split('\n')) {
        if (!line) continue
        try {
          const event = JSON.parse(line)
          if (!event || !event.id) continue
          if (event.instanceId && !pinned.has(resolveAliasId(event.instanceId, config))) continue
          broadcast(event)
        } catch {
          // Ignore a partial last line.
        }
      }
    }
    watchTimer = setInterval(() => {
      tick().catch(() => {})
    }, 500)
    watchTimer.unref?.()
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

  async function readEvents(since, limit = 200) {
    const config = await readConfig()
    const pinned = new Set(config?.pinnedInstanceIds ?? [])
    let text
    try {
      text = await fs.readFile(eventsPath, 'utf8')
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
      if (event.instanceId && !pinned.has(resolveAliasId(event.instanceId, config))) continue
      const at = Date.parse(event.at)
      if (Number.isFinite(threshold) && Number.isFinite(at) && at <= threshold) continue
      events.push(event)
    }
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)))
    return events.slice(0, limit)
  }

  /** 关闭所有 SSE 订阅；密钥轮换或网关关闭时使用。 */
  function closeSubscribers() {
    for (const res of subscribers) {
      try {
        res.end()
      } catch {
        // 已断开的订阅无需处理。
      }
    }
    subscribers.clear()
  }

  /** 更新 SSE 订阅上限；网关读取隐藏安全配置后调用。 */
  function setMaxSubscribers(value) {
    if (Number.isInteger(value) && value > 0) maxSubscribers = value
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const config = await readConfig()
    const pathname = stripBasePath(url.pathname)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (pathname === '/healthz') {
      sendJson(res, 200, { ok: true, v: 1, version })
      return
    }
    if (pathname === '/') {
      sendText(res, 200, 'DSH Mobile helper is running.\nOpen the permanent link from the DSH plugin card.\n')
      return
    }
    if (pathname === '/v1/status') {
      if (!requireAuth(req, res, config)) return
      sendJson(res, 200, await buildStatus({ req }))
      return
    }
    if (pathname.startsWith('/v1/instances/') && pathname.endsWith('/token')) {
      if (!requireAuth(req, res, config)) return
      const requested = decodeURIComponent(pathname.slice('/v1/instances/'.length, -'/token'.length))
      const id = resolveAliasId(requested, config)
      const records = await readInstances(config)
      const record = records.find((item) => item.id === id)
      if (!record) {
        sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown or unpinned instance' } })
        return
      }
      if (!record.online) {
        sendJson(res, 503, { v: 1, error: { code: 'offline', message: 'instance is offline' } })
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
      if (!requireAuth(req, res, config)) return
      const records = await readInstances(config)
      await noteTransitions(records)
      const since = url.searchParams.get('since')
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200))
      sendJson(res, 200, { v: 1, serverTime: nowIso(), events: await readEvents(since, limit) })
      return
    }
    if (pathname === '/v1/stream') {
      if (!requireAuth(req, res, config)) return
      if (subscribers.size >= maxSubscribers) {
        sendJson(res, 503, { v: 1, error: { code: 'busy', message: 'too many event streams' } })
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(`retry: 3000\n\nevent: hello\ndata: ${JSON.stringify({ v: 1, serverTime: nowIso() })}\n\n`)
      const since = url.searchParams.get('since') ?? req.headers['last-event-id'] ?? null
      for (const event of await readEvents(since, 200)) {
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
    const permanent = pathname.match(/^\/([A-Za-z0-9_-]{20,})(?:\/i\/([^/]+))?\/?$/)
    if (permanent) {
      if (!config || !safeEqual(permanent[1], config.secret)) {
        sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown link' } })
        return
      }
      const records = await readInstances(config)
      const wanted = permanent[2] ? resolveAliasId(decodeURIComponent(permanent[2]), config) : null
      const defaultId = config.defaultInstanceId ? resolveAliasId(config.defaultInstanceId, config) : null
      const record = wanted
        ? records.find((item) => item.id === wanted)
        : records.find((item) => item.id === defaultId)
          ?? records.find((item) => item.online)
          ?? records[0]
      if (!record) {
        if (wanted) {
          sendJson(res, 404, { v: 1, error: { code: 'not-found', message: 'unknown or unpinned instance' } })
        } else {
          sendText(res, 503, 'No pinned DSH instance is registered on this machine.\n', {
            'referrer-policy': 'no-referrer',
          })
        }
        return
      }
      if (!record.online) {
        sendText(res, 503, 'This DSH instance is pinned but currently offline.\n', {
          'referrer-policy': 'no-referrer',
        })
        return
      }
      const requestOrigin = originOf(req, 0)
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
  }

  return {
    handle,
    buildStatus,
    readEvents,
    readInstances,
    setMaxSubscribers,
    close: async () => {
      closeSubscribers()
      if (refreshTimer) clearInterval(refreshTimer)
      if (watchTimer) clearInterval(watchTimer)
      refreshTimer = null
      watchTimer = null
      watching = false
    },
  }
}

/** Follow instanceAliases until a canonical id is found. */
export function resolveAliasId(id, config) {
  let value = String(id ?? '')
  const aliases = config?.instanceAliases
  if (!aliases || typeof aliases !== 'object') return value
  const seen = new Set()
  while (aliases[value] && !seen.has(value)) {
    seen.add(value)
    value = aliases[value]
  }
  return value
}

/** Remove the public /dsh/p prefix, if present. */
function stripBasePath(pathname) {
  const base = HELPER_BASE_PATH
  if (!base) return pathname
  if (pathname === base) return '/'
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length) || '/'
  return pathname
}

function schemeOf(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
  if (forwarded === 'https' || forwarded === 'http') return forwarded
  return req.socket?.encrypted ? 'https' : 'http'
}

function originOf(req, fallbackPort) {
  const host = String(req.headers.host ?? `127.0.0.1:${fallbackPort}`)
  return `${schemeOf(req)}://${host}`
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
 * 机器密钥：优先使用网关注入的专用头，保留 Bearer 兼容本地直连。
 * 网关的 Basic Auth 会占用 Authorization，所以通过网关时必须用专用头。
 */
function machineSecret(req) {
  const custom = String(req.headers['x-dsh-mobile-secret'] ?? '').trim()
  return custom || bearer(req)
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
