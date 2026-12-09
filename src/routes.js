/**
 * 文件作用：定义单端口接入模型，包括内置网关配置、接入方式、实例路径分配和地址生成。
 *
 * 所有公网入口最终都指向插件内置的 Node 网关；网关按 /dsh/vN 路径把请求转给
 * 各 DSH 实例，helper 固定在 /dsh/p 下。这里只做纯数据校验和路径计算，
 * 不启动服务器，也不访问网络，便于单元测试。
 */
import {
  DEFAULT_GATEWAY_LISTEN,
  DEFAULT_TAILSCALE_FUNNEL_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  HELPER_BASE_PATH,
  INSTANCE_PATH_PREFIX,
} from './constants.js'
import { normalizePasswordRecord } from './password.js'
import { GATEWAY_SECURITY_DEFAULTS, normalizeGatewaySecurity } from './security.js'

const ROUTE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const INSTANCE_PATH = /^v[1-9][0-9]{0,2}$/

/** Tailscale 方式的默认端口；同一端口不能同时是 Serve 和 Funnel。 */
export const TAILSCALE_DEFAULT_PORTS = {
  'tailscale-serve': DEFAULT_TAILSCALE_SERVE_PORT,
  'tailscale-funnel': DEFAULT_TAILSCALE_FUNNEL_PORT,
}

/** 返回默认网关配置；网关是单端口模型的核心。 */
export function defaultGateway() {
  return {
    enabled: true,
    listen: DEFAULT_GATEWAY_LISTEN,
    auth: {
      user: 'dsh',
      salt: null,
      hash: null,
      iterations: 32768,
      keyLength: 32,
      configuredAt: null,
    },
    security: { ...GATEWAY_SECURITY_DEFAULTS },
  }
}

/** 返回默认接入方式：保留 Tailscale Serve，Funnel 默认关闭。 */
export function defaultRoutes() {
  return [
    {
      id: 'tailscale-serve',
      kind: 'tailscale',
      provider: 'tailscale-serve',
      label: 'Tailscale 内网',
      enabled: true,
      httpsPort: DEFAULT_TAILSCALE_SERVE_PORT,
      publicOrigin: null,
    },
    {
      id: 'tailscale-funnel',
      kind: 'tailscale',
      provider: 'tailscale-funnel',
      label: 'Tailscale Funnel',
      enabled: false,
      httpsPort: DEFAULT_TAILSCALE_FUNNEL_PORT,
      publicOrigin: null,
    },
  ]
}

/** 只接受回环地址和端口，避免网关被误绑到公网。 */
export function normalizeListen(value, fallback = DEFAULT_GATEWAY_LISTEN) {
  const text = String(value ?? '').trim()
  const match = text.match(/^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/)
  if (!match) return fallback
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fallback
  return `${match[1]}:${port}`
}

/** 规范化网关配置；密码只保存 scrypt 记录，不保存明文。 */
export function normalizeGateway(value) {
  const source = value && typeof value === 'object' ? value : {}
  const auth = source.auth && typeof source.auth === 'object' ? source.auth : {}
  const user = String(auth.user ?? 'dsh').trim()
  const record = normalizePasswordRecord(auth)
  return {
    ...defaultGateway(),
    ...source,
    enabled: source.enabled !== false,
    listen: normalizeListen(source.listen),
    auth: {
      user: /^[A-Za-z0-9._-]{1,32}$/.test(user) ? user : 'dsh',
      salt: record?.salt ?? null,
      hash: record?.hash ?? null,
      iterations: record?.iterations ?? 32768,
      keyLength: record?.keyLength ?? 32,
      configuredAt: record?.configuredAt ?? null,
    },
  }
}

/** 只接受 https://host[:port]，不允许路径、查询、片段和用户信息。 */
export function normalizePublicOrigin(value) {
  let url
  try {
    url = new URL(String(value ?? '').trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.pathname !== '/' || url.search || url.hash) return null
  const host = url.hostname.toLowerCase()
  if (!host || host.length > 253 || !HOST.test(host)) return null
  const port = url.port ? Number(url.port) : 443
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return port === 443 ? `https://${host}` : `https://${host}:${port}`
}

/** 规范化一条接入方式。 */
export function normalizeRoute(value) {
  const source = value && typeof value === 'object' ? value : {}
  const id = String(source.id ?? '')
  if (!ROUTE_ID.test(id)) return null
  const kind = source.kind === 'tailscale' ? 'tailscale' : 'external'
  const provider = String(source.provider ?? (kind === 'tailscale' ? id : 'manual'))
  const label = String(source.label ?? id).trim().slice(0, 80) || id
  if (kind === 'tailscale') {
    const defaultPort = TAILSCALE_DEFAULT_PORTS[id] ?? 443
    const port = Number(source.httpsPort ?? defaultPort)
    return {
      id,
      kind,
      provider,
      label,
      enabled: source.enabled === true,
      httpsPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : defaultPort,
      publicOrigin: null,
    }
  }
  return {
    id,
    kind,
    provider,
    label,
    enabled: source.enabled === true,
    httpsPort: null,
    publicOrigin: normalizePublicOrigin(source.publicOrigin),
  }
}

/** 规范化接入方式列表。 */
export function normalizeRoutes(value) {
  const list = Array.isArray(value) ? value : []
  const routes = []
  const seen = new Set()
  for (const item of list) {
    const route = normalizeRoute(item)
    if (!route || seen.has(route.id)) continue
    seen.add(route.id)
    routes.push(route)
  }
  if (routes.length === 0) routes.push(...defaultRoutes())
  return routes
}

/**
 * 给实例分配稳定的 /dsh/vN 路径。
 *
 * `pinnedIds` 里的第一个存在记录固定拿 v1；其他固定实例优先复用已保存路径，
 * 未固定实例再按启动时间分配剩余路径。这样即使最早启动的旧记录被回收，v1
 * 也不会漂移到另一个实例上。
 *
 * @param instances 实例记录数组，至少包含 id/startedAt。
 * @param saved 上一次保存的 id -> path 映射。
 * @param pinnedIds 固定实例的 id 顺序；第一个固定实例拥有 v1。
 * @returns `{ paths, changed }`。
 */
export function assignInstancePaths(instances, saved = {}, pinnedIds = []) {
  const ordered = [...instances].sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
  const paths = {}
  const used = new Set()
  if (ordered.length === 0) return { paths, changed: false }

  const byId = new Map(ordered.map((instance) => [instance.id, instance]))
  const pinned = []
  const seen = new Set()
  for (const id of Array.isArray(pinnedIds) ? pinnedIds : []) {
    if (!byId.has(id) || seen.has(id)) continue
    seen.add(id)
    pinned.push(byId.get(id))
  }
  const primary = pinned[0] ?? ordered[0]
  const unpinned = ordered.filter((instance) => instance.id !== primary.id && !seen.has(instance.id))

  paths[primary.id] = 'v1'
  used.add('v1')

  const rest = [...pinned.slice(1), ...unpinned]
  for (const instance of rest) {
    const candidate = String(saved?.[instance.id] ?? '')
    if (INSTANCE_PATH.test(candidate) && !used.has(candidate)) {
      paths[instance.id] = candidate
      used.add(candidate)
      continue
    }
    let index = 2
    while (used.has(`v${index}`)) index += 1
    paths[instance.id] = `v${index}`
    used.add(`v${index}`)
  }
  const changed = Object.keys(paths).some((id) => saved?.[id] !== paths[id])
    || Object.keys(saved ?? {}).some((id) => !(id in paths))
  return { paths, changed }
}

/** 从公网 origin 和实例路径生成实例访问地址。 */
export function instanceOrigin(publicOrigin, instancePath) {
  const origin = normalizePublicOrigin(publicOrigin)
  if (!origin || !INSTANCE_PATH.test(String(instancePath))) return null
  return `${origin}${INSTANCE_PATH_PREFIX}/${instancePath}`
}

/** helper 的对外基础地址，固定挂在 /dsh/p。 */
export function helperBase(publicOrigin) {
  const origin = normalizePublicOrigin(publicOrigin)
  return origin ? `${origin}${HELPER_BASE_PATH}` : null
}

/** 从接入方式里取出公网 origin；Tailscale 方式由运行时环境传入。 */
export function routeOrigin(route, tailscaleDnsName) {
  if (!route || route.enabled !== true) return null
  if (route.kind === 'tailscale') {
    if (!tailscaleDnsName) return null
    return normalizePublicOrigin(`https://${tailscaleDnsName}:${route.httpsPort ?? DEFAULT_TAILSCALE_SERVE_PORT}`)
  }
  return normalizePublicOrigin(route.publicOrigin)
}
