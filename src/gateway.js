/**
 * 文件作用：内置网关 + Tailscale 网关规则的对账逻辑。
 *
 * 网关进程由 GatewaySupervisor 管理，按 /dsh/vN 路径转发并执行 Basic Auth；
 * helper 已在网关进程内，不再需要 helper 端口或 targets.helper。本模块负责：
 * - 只给已固定实例分配对外路由；
 * - 写 gateway.json（认证、各实例端口）；
 * - 启动/复用网关进程并探测认证是否生效；
 * - 把 Tailscale Serve/Funnel 规则指向网关；
 * - 清理旧版 helper/实例独立端口规则；
 * - 产出可被 API/实例记录消费的接入计划。
 */
import { join } from 'node:path'
import { GATEWAY_CONFIG_VERSION } from './constants.js'
import { createPasswordRecord, normalizePasswordRecord } from './password.js'
import {
  assignInstancePaths,
  helperBase,
  instanceOrigin,
  normalizeGateway,
  normalizePublicOrigin,
  routeOrigin,
} from './routes.js'
import { nowIso, readJson, redactSecrets, writeJsonAtomic } from './util.js'

export class GatewayManager {
  constructor(options) {
    this.state = options.state
    this.env = options.env
    this.supervisor = options.supervisor
    this.logger = options.logger ?? console
    this.fetch = options.fetch ?? globalThis.fetch
    this.last = null
  }

  get configPath() {
    return join(this.state.dir, 'gateway.json')
  }

  /**
   * 写网关进程读取的配置；密码记录里没有明文。
   *
   * @param gateway 待规范化的网关配置。
   * @param targets 实例路径到 DSH 端口的映射。
   * @param options.hosts 允许的公开 Host 主机名；为空数组时只允许回环地址。
   * @returns 配置文件路径。
   */
  async writeGatewayConfig(gateway, targets, options = {}) {
    const normalized = normalizeGateway(gateway)
    const hosts = Array.isArray(options.hosts)
      ? [...new Set(options.hosts.map(normalizeHostname).filter(Boolean))]
      : []
    await writeJsonAtomic(this.configPath, {
      v: GATEWAY_CONFIG_VERSION,
      machineId: this.state.config?.machineId ?? null,
      listen: normalized.listen,
      enabled: normalized.enabled,
      auth: normalized.auth,
      security: normalized.security,
      hosts,
      targets,
      updatedAt: nowIso(),
    })
    return this.configPath
  }

  /** 读取当前 gateway.json 里的允许 Host，供只改密码时保留原值。 */
  async readConfigHosts() {
    const current = await readJson(this.configPath, null).catch(() => null)
    return Array.isArray(current?.hosts) ? current.hosts : []
  }

  /** 探测网关：只认 healthz 的 401，200 视为认证漏配。 */
  async probe(gateway = normalizeGateway(this.state.config?.settings?.gateway)) {
    const result = {
      enabled: gateway.enabled === true,
      authConfigured: Boolean(gateway.auth.hash && gateway.auth.salt),
      user: gateway.auth.user,
      listen: gateway.listen,
      running: false,
      authEnforced: false,
      ok: false,
      errorKind: null,
      error: null,
    }
    if (!result.enabled) {
      result.errorKind = 'gateway-disabled'
      return result
    }
    if (!result.authConfigured) {
      result.errorKind = 'gateway-auth-missing'
      result.error = '网关尚未设置访问密码'
      return result
    }
    try {
      const response = await this.fetch(`http://${gateway.listen}/__dsh_gateway/healthz`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(2000),
      })
      result.running = true
      if (response.status === 401) {
        result.authEnforced = true
        result.ok = true
      } else if (response.status === 200) {
        result.errorKind = 'gateway-auth-bypass'
        result.error = '网关未执行 Basic Auth：无凭据请求返回了 200'
      } else if (response.status === 503) {
        result.errorKind = 'gateway-auth-missing'
        result.error = '网关返回 503：认证配置不完整'
      } else if (response.status === 502 || response.status === 504) {
        result.errorKind = 'gateway-upstream-error'
        result.error = `网关返回 ${response.status}`
      } else {
        result.errorKind = 'gateway-unexpected-status'
        result.error = `网关返回 HTTP ${response.status}`
      }
    } catch {
      result.errorKind = 'gateway-not-running'
      result.error = `无法连接 ${gateway.listen}：内置网关没有运行或没有监听这个地址。`
    }
    return result
  }

  /** 对账所有接入方式；返回计划，不直接写实例记录。 */
  async reconcile({ instances }) {
    return this.state.withServeLock(async () => {
      await this.state.reloadConfig()
      let config = this.state.config
      const gateway = normalizeGateway(config?.settings?.gateway)
      const routes = Array.isArray(config?.settings?.routes) ? config.settings.routes : []
      const pinnedIds = Array.isArray(config?.pinnedInstanceIds) ? config.pinnedInstanceIds : []
      const pinned = new Set(pinnedIds)
      const pathResult = assignInstancePaths(instances, config?.settings?.instancePaths, pinnedIds)
      if (pathResult.changed) {
        config = await this.state.mutateConfig((draft) => ({
          ...draft,
          settings: { ...draft.settings, instancePaths: pathResult.paths },
        }))
      }
      const environment = await this.env.refresh()
      const dnsName = environment?.tailscale?.dnsName ?? null
      const allowedHosts = collectAllowedHosts(routes, dnsName)
      const errors = []
      const warnings = []
      const instancePorts = {}
      for (const instance of instances) {
        if (Number.isInteger(instance.dshPort) && instance.dshPort > 0) instancePorts[instance.id] = instance.dshPort
      }
      // Only pinned instances are exposed through the gateway.
      const pathPorts = {}
      for (const [id, path] of Object.entries(pathResult.paths)) {
        if (instancePorts[id] && pinned.has(id)) pathPorts[path] = instancePorts[id]
      }

      let probe
      if (gateway.enabled) {
        await this.writeGatewayConfig(gateway, { instances: pathPorts }, { hosts: allowedHosts })
        try {
          await this.supervisor.ensure()
        } catch (error) {
          errors.push({
            kind: error?.gatewayKind ?? 'gateway-spawn-failed',
            message: String(error?.message ?? error),
          })
        }
        probe = await this.probe(gateway)
      } else {
        await this.supervisor.stop().catch(() => {})
        probe = await this.probe(gateway)
      }
      if (!probe.ok && probe.errorKind) {
        errors.push({ kind: probe.errorKind, message: probe.error })
      }

      const serveState = await this.state.loadServe()
      const owned = Array.isArray(serveState.owned) ? [...serveState.owned] : []
      const status = await this.env.serveStatus()
      const mappings = status.mappings ?? []
      if (!status.ok) warnings.push(`tailscale status unavailable: ${status.errorKind ?? 'unknown'}`)
      const legacyChanged = await this.removeLegacyRules({ owned, mappings, status })

      const gatewayPort = Number(gateway.listen.split(':').pop())
      const routePlans = []
      const usedPorts = new Map()
      for (const route of routes) {
        if (route.kind !== 'tailscale') continue
        if (route.enabled !== true) {
          await this.removeRouteRule(route, owned, mappings)
          routePlans.push({ ...route, origin: null, error: null })
          continue
        }
        if (!probe.ok || !gatewayPort) {
          await this.removeRouteRule(route, owned, mappings)
          routePlans.push({ ...route, origin: null, error: probe.errorKind ?? 'gateway-not-ready' })
          continue
        }
        if (usedPorts.has(route.httpsPort)) {
          errors.push({
            kind: 'serve-port-in-use',
            message: `Tailscale 端口 ${route.httpsPort} 被多个接入方式占用`,
          })
          routePlans.push({ ...route, origin: null, error: 'serve-port-in-use' })
          continue
        }
        usedPorts.set(route.httpsPort, route.id)
        const rule = await this.ensureRouteRule({ route, gatewayPort, owned, mappings, status })
        if (rule.errorKind) errors.push({ kind: rule.errorKind, message: rule.error })
        const origin = rule.errorKind ? null : routeOrigin(route, dnsName)
        routePlans.push({ ...route, origin, error: rule.errorKind ?? null })
      }

      for (const route of routes) {
        if (route.kind === 'tailscale') continue
        const origin = route.enabled === true ? routeOrigin(route, dnsName) : null
        if (route.enabled === true && !origin) {
          errors.push({ kind: 'route-origin-invalid', message: `接入方式 ${route.id} 的公网地址无效` })
        }
        routePlans.push({ ...route, origin, error: route.enabled === true && !origin ? 'route-origin-invalid' : null })
      }

      if (status.ok) await this.state.saveServe({ v: 3, owned, gateway: probe, updatedAt: nowIso() })
      else if (legacyChanged) warnings.push('legacy serve rules are still present; retry after tailscale is available')

      const primaryId = this.pickPrimary(config?.settings?.primaryRouteId, routePlans)
      if (primaryId && primaryId !== config.settings.primaryRouteId) {
        config = await this.state.mutateConfig((draft) => ({
          ...draft,
          settings: { ...draft.settings, primaryRouteId: primaryId },
        }))
      }
      const primary = routePlans.find((route) => route.id === primaryId && route.enabled && route.origin) ?? null
      const instanceOrigins = {}
      for (const instance of instances) {
        if (!pinned.has(instance.id)) continue
        const path = pathResult.paths[instance.id]
        if (primary?.origin) instanceOrigins[instance.id] = instanceOrigin(primary.origin, path)
      }

      const plan = {
        available: probe.ok,
        gateway: { ...probe, configPath: this.configPath },
        hosts: allowedHosts,
        paths: pathResult.paths,
        routes: routePlans,
        primaryRouteId: primary?.id ?? null,
        primaryOrigin: primary?.origin ?? null,
        helperBase: primary?.origin ? helperBase(primary.origin) : null,
        instanceOrigins: Object.fromEntries(Object.entries(instanceOrigins).filter(([, value]) => value)),
        warnings,
        errors,
      }
      this.last = plan
      return plan
    })
  }

  pickPrimary(saved, routes) {
    const usable = routes.filter((route) => route.enabled === true && route.origin)
    if (saved && usable.some((route) => route.id === saved)) return saved
    return usable[0]?.id ?? null
  }

  /**
   * 旧版本把 helper 和每个实例分别映射到独立 HTTPS 端口。新版只保留一条
   * gateway 规则；这里只删除仍由本插件拥有且目标匹配的旧条目。
   */
  async removeLegacyRules({ owned, mappings, status }) {
    let changed = false
    for (let index = owned.length - 1; index >= 0; index -= 1) {
      const entry = owned[index]
      if (entry?.kind !== 'helper' && entry?.kind !== 'instance') continue
      if (!status?.ok) continue
      const current = mappings.find((mapping) => mapping.port === entry.httpsPort && mapping.mount === '/')
      if (!current) {
        owned.splice(index, 1)
        changed = true
        continue
      }
      if (current.targetPort !== entry.targetPort) {
        // Somebody else now owns that port; forget the record without touching it.
        owned.splice(index, 1)
        changed = true
        continue
      }
      const result = entry.mode === 'funnel'
        ? await this.env.removeFunnel(entry.httpsPort)
        : await this.env.removeServe(entry.httpsPort)
      if (result.ok) {
        owned.splice(index, 1)
        changed = true
      }
    }
    return changed
  }

  async ensureRouteRule({ route, gatewayPort, owned, mappings, status }) {
    const mode = route.provider === 'tailscale-funnel' ? 'funnel' : 'serve'
    const port = route.httpsPort
    const ownerIndex = owned.findIndex((entry) => entry.kind === 'gateway' && entry.key === route.id)
    const owner = ownerIndex >= 0 ? owned[ownerIndex] : null
    // 用户改了端口或 Serve/Funnel 模式时，先删除本插件在该旧端口上的规则，
    // 否则旧规则会留在 Tailscale 里并继续指向网关。
    if (owner && (owner.httpsPort !== port || owner.mode !== mode)) {
      if (!status.ok) {
        return { ok: false, errorKind: status.errorKind ?? 'serve-unavailable', error: status.error }
      }
      const oldMapping = mappings.find((mapping) => mapping.port === owner.httpsPort && mapping.mount === '/')
      if (oldMapping && oldMapping.targetPort === owner.targetPort) {
        const removed = owner.mode === 'funnel'
          ? await this.env.removeFunnel(owner.httpsPort)
          : await this.env.removeServe(owner.httpsPort)
        if (!removed.ok) {
          return {
            ok: false,
            errorKind: removed.errorKind ?? 'serve-remove-failed',
            error: removed.error,
          }
        }
      }
      owned.splice(ownerIndex, 1)
    }
    const existing = mappings.find((mapping) => mapping.port === port && mapping.mount === '/')
    const targetMatches = existing && existing.targetPort === gatewayPort
    const modeMatches = existing && existing.funnel === (mode === 'funnel')

    if (targetMatches && modeMatches) {
      this.rememberOwned(owned, { kind: 'gateway', key: route.id, httpsPort: port, targetPort: gatewayPort, mode })
      return { ok: true }
    }
    if (existing && !targetMatches) {
      return {
        ok: false,
        errorKind: 'serve-port-in-use',
        error: `Tailscale 端口 ${port} 已被其他规则占用`,
      }
    }
    if (!status.ok) {
      return { ok: false, errorKind: status.errorKind ?? 'serve-unavailable', error: status.error }
    }
    const result = mode === 'funnel'
      ? await this.env.addFunnel(port, gatewayPort)
      : await this.env.addServe(port, gatewayPort)
    if (!result.ok) {
      return { ok: false, errorKind: result.errorKind ?? 'tailscale-command-failed', error: result.error }
    }
    this.rememberOwned(owned, { kind: 'gateway', key: route.id, httpsPort: port, targetPort: gatewayPort, mode })
    return { ok: true }
  }

  async removeRouteRule(route, owned, mappings) {
    const index = owned.findIndex((entry) => entry.kind === 'gateway' && entry.key === route.id)
    if (index < 0) return { ok: true, skipped: true }
    const entry = owned[index]
    const current = mappings.find((mapping) => mapping.port === entry.httpsPort && mapping.mount === '/')
    if (!current || current.targetPort !== entry.targetPort) {
      owned.splice(index, 1)
      return { ok: true, skipped: true }
    }
    const result = entry.mode === 'funnel'
      ? await this.env.removeFunnel(entry.httpsPort)
      : await this.env.removeServe(entry.httpsPort)
    if (result.ok) owned.splice(index, 1)
    return result
  }

  rememberOwned(owned, entry) {
    const index = owned.findIndex((item) => item.kind === entry.kind && item.key === entry.key)
    const next = { ...entry, updatedAt: nowIso() }
    if (index >= 0) owned[index] = next
    else owned.push(next)
  }

  /** 保存网关设置；密码只生成 scrypt 记录，不保存明文。 */
  async setGateway({ listen, user, password }) {
    const current = normalizeGateway(this.state.config?.settings?.gateway)
    const nextUser = user ? String(user).trim() : current.auth.user
    const nextAuth = password
      ? { ...current.auth, ...(await createPasswordRecord(password, { username: nextUser })) }
      : current.auth
    const nextGateway = normalizeGateway({
      ...current,
      ...(listen !== undefined ? { listen } : {}),
      auth: {
        ...nextAuth,
        user: nextUser,
      },
    })
    const listenChanged = nextGateway.listen !== current.listen
    await this.state.mutateConfig((config) => ({
      ...config,
      settings: { ...config.settings, gateway: nextGateway },
    }))
    await this.reconcileForTargets()
    if (listenChanged) await this.supervisor.restart()
    return {
      ok: true,
      configuredAt: nextGateway.auth.configuredAt,
      listen: nextGateway.listen,
      restarted: listenChanged,
    }
  }

  /** 只更新 gateway.json 的 targets 和隐藏安全配置，不重新分配路径。 */
  async reconcileForTargets() {
    const config = this.state.config
    const gateway = normalizeGateway(config?.settings?.gateway)
    const records = await this.state.listInstances()
    const paths = config?.settings?.instancePaths ?? {}
    const pinned = new Set(config?.pinnedInstanceIds ?? [])
    const instances = {}
    for (const record of records) {
      if (!pinned.has(record.id)) continue
      const path = paths[record.id]
      if (path && Number.isInteger(record.dshPort)) instances[path] = record.dshPort
    }
    const hosts = Array.isArray(this.last?.hosts) ? this.last.hosts : await this.readConfigHosts()
    await this.writeGatewayConfig(gateway, { instances }, { hosts })
  }

  /** 删除所有由本插件写入的 Tailscale 网关规则和旧版独立端口规则。 */
  async removeOwned() {
    return this.state.withServeLock(async () => {
      const serveState = await this.state.loadServe()
      const status = await this.env.serveStatus()
      if (!status.ok) {
        return { ok: false, error: status.error, errorKind: status.errorKind, removed: [], skipped: [] }
      }
      const mappings = status.mappings ?? []
      const removed = []
      const skipped = []
      const owned = [...(serveState.owned ?? [])]
      await this.removeLegacyRules({ owned, mappings, status })
      for (const entry of owned.filter((item) => item.kind === 'gateway')) {
        const current = mappings.find((mapping) => mapping.port === entry.httpsPort && mapping.mount === '/')
        if (!current) {
          skipped.push({ ...entry, reason: 'not-present' })
          continue
        }
        if (current.targetPort !== entry.targetPort) {
          skipped.push({ ...entry, reason: 'target-changed' })
          continue
        }
        const result = entry.mode === 'funnel'
          ? await this.env.removeFunnel(entry.httpsPort)
          : await this.env.removeServe(entry.httpsPort)
        if (result.ok) removed.push(entry)
        else skipped.push({ ...entry, reason: result.errorKind ?? 'remove-failed' })
      }
      await this.state.saveServe({ v: 3, owned: [], updatedAt: nowIso() })
      return { ok: true, removed, skipped }
    })
  }

  /** 只读快照，供设置页展示。 */
  async snapshot() {
    await this.state.reloadConfig()
    const gateway = normalizeGateway(this.state.config?.settings?.gateway)
    const probe = await this.probe(gateway)
    const supervisorStatus = await this.supervisor.status().catch(() => null)
    const logTail = supervisorStatus && typeof this.supervisor.logTail === 'function'
      ? (await this.supervisor.logTail(40).catch(() => [])).map((line) => redactSecrets(line))
      : []
    const supervisor = supervisorStatus ? { ...supervisorStatus, logTail } : null
    const status = await readJson(join(this.state.dir, 'gateway-status.json'), null).catch(() => null)
    return {
      gateway: {
        ...probe,
        configPath: this.configPath,
        supervisor,
        security: status?.security ?? null,
        securityAt: status?.at ?? null,
      },
      routes: this.state.config?.settings?.routes ?? [],
      instancePaths: this.state.config?.settings?.instancePaths ?? {},
      primaryRouteId: this.state.config?.settings?.primaryRouteId ?? null,
    }
  }
}

/** 把 URL 或主机名规范成小写、无尾部点的主机名。 */
function normalizeHostname(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!text || text.length > 253) return null
  return text
}

/**
 * 从启用的接入方式收集允许的公网 Host。
 *
 * @param routes 接入方式数组。
 * @param dnsName Tailscale 的 tailnet 域名；没有 Tailscale 时为空。
 * @returns 去重后的主机名数组；空数组表示只允许回环地址。
 */
function collectAllowedHosts(routes, dnsName) {
  const hosts = new Set()
  for (const route of Array.isArray(routes) ? routes : []) {
    if (route?.enabled !== true) continue
    const origin = routeOrigin(route, dnsName)
    if (!origin) continue
    try {
      hosts.add(new URL(origin).hostname.toLowerCase())
    } catch {
      // 无效 origin 会被接入状态单独报告。
    }
  }
  return [...hosts]
}

export function safePublicOrigin(value) {
  try {
    return normalizePublicOrigin(value)
  } catch {
    return null
  }
}

export { normalizePasswordRecord }
