/**
 * Authenticated management routes used only by the plugin's Settings page on
 * the DSH origin. Every request passes DSH's Host/Origin and browser-cookie
 * admission first; the gateway and Tailscale are the only external systems.
 */
import { HELPER_BASE_PATH, TAILSCALE_FUNNEL_PORTS } from './constants.js'
import { resolveAliasId } from './helper-app.js'
import { buildLaunchCommand, isTrustConfigured, permanentUrl } from './links.js'
import { isRecordLive } from './liveness.js'
import { isLocalAdminRequest, isLoopbackHostname } from './security.js'
import { makeQr } from './qr.js'
import { normalizeRoute } from './routes.js'
import { addTrustedHost, liveTrustStatus, trustPatchSnippet } from './trust.js'
import { nowIso, redactSecrets, truncate } from './util.js'

const STATE_PATH = '/dsh-mobile/api/state'
const ACTION_PATH = '/dsh-mobile/api/action'
const MAX_BODY = 64 * 1024
const LOCAL_ONLY_ACTIONS = new Set(['save-gateway', 'cleanup'])

/** 这些错误只影响 Tailscale 接入方式，不影响已经可用的 Manual 入口。 */
const OPTIONAL_TAILSCALE_ERRORS = new Set([
  'tailscale-missing',
  'container-without-tailscale',
  'tailscale-not-running',
  'tailscale-login-required',
  'tailscale-permission',
  'tailscale-https-disabled',
  'tailscale-offline',
  'tailnet-dns-missing',
  'funnel-not-enabled',
  'funnel-port-not-allowed',
  'funnel-approval-required',
  'serve-unavailable',
  'serve-port-in-use',
  'tailscale-command-failed',
])

export class PluginApi {
  constructor(deps) {
    this.ctx = deps.ctx
    this.state = deps.state
    this.env = deps.env
    this.serve = deps.serve
    this.autostart = deps.autostart
    this.instance = deps.instance
    this.events = deps.events
    this.reconcile = deps.reconcile
    this.reap = deps.reap ?? (async () => [])
    this.discover = deps.discover ?? (async () => [])
    this.logger = deps.logger ?? console
  }

  register() {
    const stateRoute = this.ctx.webServer.register({
      kind: 'exact',
      path: STATE_PATH,
      auth: 'required',
      handler: (req, res, peer) => {
        void this.handleState(req, res, peer)
      },
    })
    const actionRoute = this.ctx.webServer.register({
      kind: 'exact',
      path: ACTION_PATH,
      auth: 'required',
      handler: (req, res, peer) => {
        void this.handleAction(req, res, peer)
      },
    })
    return () => {
      stateRoute()
      actionRoute()
    }
  }

  /**
   * 拒绝不满足访问条件的请求。
   * 新版 DSH 的 WebServer 默认要求认证并把 Peer 传给处理函数，这里额外要求 owner；
   * 旧版 DSH 不传 Peer，继续使用 connection.requestRejection 做 Host 和 cookie 准入。
   * @param {object} req HTTP 请求。
   * @param {object} res HTTP 响应。
   * @param {object} [peer] DSH 0.3 传入的已认证身份。
   * @returns {boolean} 已写出拒绝响应时为 true。
   */
  rejected(req, res, peer) {
    if (peer !== undefined && peer?.principal?.kind !== 'owner') {
      res.writeHead(403, { 'cache-control': 'no-store' })
      res.end()
      return true
    }
    const rejection = this.ctx.connection?.requestRejection?.(req)
    if (rejection === undefined) return false
    res.writeHead(rejection, { 'cache-control': 'no-store' })
    res.end()
    return true
  }

  /**
   * 返回设置页需要的插件状态。
   * @param {object} req HTTP 请求。
   * @param {object} res HTTP 响应。
   * @param {object} [peer] DSH 0.3 传入的已认证身份。
   * @returns {Promise<void>} 响应写完时结束。
   */
  async handleState(req, res, peer) {
    if (this.rejected(req, res, peer)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
      return
    }
    try {
      const state = await this.buildState({ req })
      sendJson(res, 200, { ok: true, state })
    } catch (error) {
      this.logger.error?.(`[dsh-mobile] state failed: ${redactSecrets(error?.stack ?? error)}`)
      sendJson(res, 500, { ok: false, error: { code: 'state-failed', message: String(error?.message ?? error) } })
    }
  }

  /**
   * 执行设置页发起的操作并返回最新状态。
   * @param {object} req HTTP 请求。
   * @param {object} res HTTP 响应。
   * @param {object} [peer] DSH 0.3 传入的已认证身份。
   * @returns {Promise<void>} 响应写完时结束。
   */
  async handleAction(req, res, peer) {
    if (this.rejected(req, res, peer)) return
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
      return
    }
    let body
    try {
      body = await readJsonBody(req, MAX_BODY)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: String(error?.message ?? error) } })
      return
    }
    const action = String(body?.action ?? '')
    try {
      const result = await this.runAction(action, body ?? {}, {
        req,
        localAdmin: isLocalAdminRequest(req),
      })
      if (result?.deleted) {
        sendJson(res, 200, { ok: true, deleted: true })
        return
      }
      const state = await this.buildState({ req })
      sendJson(res, 200, { ok: true, result: result ?? null, state })
    } catch (error) {
      this.logger.warn?.(`[dsh-mobile] action ${action} failed: ${redactSecrets(error?.message ?? error)}`)
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 400
      sendJson(res, status, {
        ok: false,
        error: { code: error?.code ?? 'action-failed', message: String(error?.message ?? error) },
      })
    }
  }

  async runAction(action, body, context = {}) {
    if (LOCAL_ONLY_ACTIONS.has(action) && context.localAdmin !== true) {
      const error = new Error('这个操作只能在服务器本机通过回环地址执行')
      error.code = 'local-admin-only'
      error.statusCode = 403
      throw error
    }
    switch (action) {
      case 'refresh': {
        await this.reap()
        await this.env.refresh({ force: true })
        await this.reconcile()
        return { refreshed: true }
      }
      case 'trust-host': {
        const host = this.primaryHost()
        if (!host) throw new Error('当前没有可用的公网入口，无法写入 trusted-host')
        return await addTrustedHost(this.ctx, host)
      }
      case 'set-tailscale-bin': {
        const raw = String(body.path ?? '').trim()
        if (raw.length > 4096) throw new Error('Tailscale 路径过长')
        await this.state.mutateConfig((config) => ({
          ...config,
          settings: { ...config.settings, tailscaleBin: raw || null },
        }))
        this.env.setTailscaleBin(raw || null)
        await this.env.refresh({ force: true })
        await this.reconcile()
        return { tailscaleBin: this.env.bin ?? null }
      }
      case 'restart-gateway': {
        const status = await this.serve.supervisor.restart()
        await this.reconcile()
        return { gateway: status }
      }
      case 'regenerate-secret': {
        await this.state.rotateSecret()
        const rotatedAt = new Date().toISOString()
        await this.state.appendEvent({
          type: 'security.secret_rotated',
          reason: 'rotated',
          detail: JSON.stringify({ rotatedAt }),
        }).catch((error) => {
          this.logger.warn?.(`[dsh-mobile] could not append rotation event: ${redactSecrets(error?.message ?? error)}`)
        })
        await this.instance.write().catch(() => {})
        return { rotatedAt }
      }
      case 'rename-machine': {
        const label = String(body.label ?? '').trim()
        if (!label || label.length > 80) throw new Error('机器名称需为 1–80 个字符')
        await this.state.mutateConfig((config) => ({ ...config, label }))
        return { label }
      }
      case 'rename-instance': {
        const id = await this.canonicalId(body.instanceId)
        const name = String(body.name ?? '').trim()
        if (!name || name.length > 80) throw new Error('实例名称需为 1–80 个字符')
        await this.state.mutateConfig((config) => ({
          ...config,
          instanceNames: { ...config.instanceNames, [id]: name },
        }))
        await this.instance.write()
        return { id, name }
      }
      case 'set-instance-pinned': {
        const id = await this.canonicalId(body.instanceId)
        const record = await this.state.getInstance(id)
        if (!record) throw new Error('未知实例')
        const pinned = body.pinned !== false
        await this.state.mutateConfig((config) => {
          const pins = new Set(config.pinnedInstanceIds ?? [])
          if (pinned) pins.add(id)
          else pins.delete(id)
          return {
            ...config,
            pinnedInstanceIds: [...pins],
            pinnedInitializedAt: config.pinnedInitializedAt ?? nowIso(),
            defaultInstanceId: !pinned && config.defaultInstanceId === id ? null : config.defaultInstanceId,
          }
        })
        if (!pinned && !isRecordLive(record, { heartbeatMs: this.state.config?.settings?.heartbeatMs })) {
          await this.removeInstance(id)
        }
        await this.reconcile()
        await this.instance.write()
        return { id, pinned }
      }
      case 'set-default-instance': {
        const id = body.instanceId ? await this.canonicalId(body.instanceId) : null
        if (id) {
          const record = await this.state.getInstance(id)
          if (!record) throw new Error('未知实例')
          await this.state.mutateConfig((config) => {
            const pins = new Set(config.pinnedInstanceIds ?? [])
            pins.add(id)
            return { ...config, defaultInstanceId: id, pinnedInstanceIds: [...pins] }
          })
        } else {
          await this.state.mutateConfig((config) => ({ ...config, defaultInstanceId: null }))
        }
        await this.reconcile()
        return { defaultInstanceId: id }
      }
      case 'save-gateway': {
        const passwordChanged = typeof body.password === 'string' && body.password.length > 0
        const result = await this.serve.setGateway({
          listen: body.listen,
          user: body.user,
          password: body.password,
        })
        if (!result.ok) throw new Error(result.error)
        if (passwordChanged) {
          await this.state.appendEvent({
            type: 'security.password_changed',
            reason: 'local',
            detail: JSON.stringify({ configuredAt: result.configuredAt ?? null }),
          }).catch((error) => {
            this.logger.warn?.(`[dsh-mobile] could not append password event: ${redactSecrets(error?.message ?? error)}`)
          })
        }
        await this.reconcile()
        return result
      }
      case 'probe-gateway': {
        return await this.serve.snapshot()
      }
      case 'reload-gateway': {
        return { gateway: await this.reconcile() }
      }
      case 'save-route': {
        const route = normalizeRoute(body.route ?? body)
        if (!route) throw new Error('接入方式配置无效')
        if (route.kind === 'tailscale' && route.provider === 'tailscale-funnel' && !TAILSCALE_FUNNEL_PORTS.includes(route.httpsPort)) {
          throw new Error('Tailscale Funnel 端口只能是 443、8443 或 10000')
        }
        if (route.kind === 'external' && !route.publicOrigin) {
          throw new Error('公网地址必须是 https://主机名[:端口]，不能带路径或查询参数')
        }
        if (route.kind === 'tailscale') {
          const conflict = (this.state.config?.settings?.routes ?? []).find((item) => (
            item.id !== route.id && item.kind === 'tailscale' && item.enabled === true && item.httpsPort === route.httpsPort
          ))
          if (conflict) throw new Error(`Tailscale 端口 ${route.httpsPort} 已被另一个接入方式使用`)
        }
        const duplicate = (this.state.config?.settings?.routes ?? []).find((item) => (
          item.id !== route.id && item.enabled === true && item.kind === 'external'
          && item.publicOrigin === route.publicOrigin && route.kind === 'external'
        ))
        if (duplicate) throw new Error('这个公网地址已经被另一个入口使用')
        await this.state.mutateConfig((config) => {
          const routes = Array.isArray(config.settings?.routes) ? [...config.settings.routes] : []
          const index = routes.findIndex((item) => item.id === route.id)
          if (index >= 0) routes[index] = route
          else routes.push(route)
          return { ...config, settings: { ...config.settings, routes } }
        })
        await this.reconcile()
        await this.instance.write()
        return { route }
      }
      case 'delete-route': {
        const id = String(body.id ?? '')
        if (id === 'tailscale-serve' || id === 'tailscale-funnel') throw new Error('内置 Tailscale 方式不能删除，只能禁用')
        await this.state.mutateConfig((config) => ({
          ...config,
          settings: {
            ...config.settings,
            routes: (config.settings?.routes ?? []).filter((route) => route.id !== id),
          },
        }))
        await this.reconcile()
        return { id }
      }
      case 'set-route-enabled': {
        const id = String(body.id ?? '')
        const enabled = body.enabled === true
        if (enabled) {
          const route = (this.state.config?.settings?.routes ?? []).find((item) => item.id === id)
          if (route?.kind === 'tailscale') {
            const conflict = (this.state.config?.settings?.routes ?? []).find((item) => (
              item.id !== id && item.kind === 'tailscale' && item.enabled === true && item.httpsPort === route.httpsPort
            ))
            if (conflict) throw new Error(`Tailscale 端口 ${route.httpsPort} 已被另一个接入方式使用`)
          }
        }
        await this.state.mutateConfig((config) => ({
          ...config,
          settings: {
            ...config.settings,
            routes: (config.settings?.routes ?? []).map((route) => (
              route.id === id ? { ...route, enabled } : route
            )),
          },
        }))
        await this.reconcile()
        return { id, enabled }
      }
      case 'set-primary-route': {
        const id = String(body.id ?? '')
        const route = (this.state.config?.settings?.routes ?? []).find((item) => item.id === id)
        if (!route) throw new Error('未知接入方式')
        if (route.enabled !== true) throw new Error('请先启用该接入方式')
        await this.state.mutateConfig((config) => ({
          ...config,
          settings: { ...config.settings, primaryRouteId: id },
        }))
        await this.reconcile()
        await this.instance.write()
        return { id }
      }
      case 'install-serve': {
        const result = await this.reconcile()
        return { serve: result }
      }
      case 'remove-serve': {
        const result = await this.serve.removeOwned()
        return { serve: result }
      }
      case 'enable-autostart': {
        const target = String(body.target ?? '')
        const host = this.primaryHost()
        if (!host) throw new Error('当前没有可用的公网入口，无法生成可信启动命令')
        if (target === 'gateway' || target === 'helper') {
          return await this.autostart.enableGateway({
            gatewayPath: this.serve.supervisor.gatewayPath,
            stateDir: this.state.dir,
          })
        }
        if (target === 'instance') {
          return await this.autostart.enableInstance({
            instanceId: this.instance.id,
            profile: this.instance.profile,
            cwd: this.instance.cwd,
            tailnetHost: host,
          })
        }
        throw new Error('unknown autostart target')
      }
      case 'disable-autostart': {
        const target = String(body.target ?? '')
        if (target === 'gateway' || target === 'helper') return await this.autostart.disableGateway()
        if (target === 'instance') return await this.autostart.disableInstance(this.instance.id)
        throw new Error('unknown autostart target')
      }
      case 'cleanup': {
        if (body.confirm !== true) throw new Error('cleanup requires confirm=true')
        await this.serve.supervisor?.stop().catch(() => {})
        await this.autostart.cleanup()
        await this.serve.removeOwned().catch(() => {})
        await this.instance.stop()
        await this.state.removeAllData()
        return { deleted: true }
      }
      default:
        throw new Error(`unknown action: ${action}`)
    }
  }

  async canonicalId(value) {
    const id = requireId(value)
    const config = await this.state.reloadConfig()
    return resolveAliasId(id, config)
  }

  async removeInstance(id) {
    await this.state.removeInstance(id)
    await this.state.mutateConfig((config) => {
      const pins = (config.pinnedInstanceIds ?? []).filter((item) => item !== id)
      const names = { ...config.instanceNames }
      const paths = { ...config.settings?.instancePaths }
      delete names[id]
      delete paths[id]
      const aliases = Object.fromEntries(
        Object.entries(config.instanceAliases ?? {}).filter(([from, target]) => from !== id && target !== id),
      )
      return {
        ...config,
        pinnedInstanceIds: pins,
        instanceNames: names,
        instanceOrder: (config.instanceOrder ?? []).filter((item) => item !== id),
        instanceAliases: aliases,
        defaultInstanceId: config.defaultInstanceId === id ? null : config.defaultInstanceId,
        settings: { ...config.settings, instancePaths: paths },
      }
    })
  }

  /** 读取最近的几条安全告警，供设置页显示横幅。 */
  async readSecurityAlerts() {
    try {
      const events = await this.state.readEventsSince(null, 500)
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      return events
        .filter((event) => typeof event?.type === 'string' && event.type.startsWith('security.'))
        .filter((event) => {
          const at = Date.parse(String(event.at ?? ''))
          return Number.isFinite(at) && at >= cutoff
        })
        .slice(-5)
        .map((event) => ({
          id: event.id,
          at: event.at,
          type: event.type,
          reason: event.reason ?? null,
          detail: event.detail ?? null,
        }))
    } catch {
      return []
    }
  }

  /** 当前主入口的 Host；用于 trusted-host 和自启命令。 */
  primaryHost() {
    const origin = this.serve.last?.primaryOrigin
    if (!origin) return null
    try {
      return new URL(origin).hostname
    } catch {
      return null
    }
  }

  async buildState(options = {}) {
    const localAdmin = isLocalAdminRequest(options.req)
    const environment = await this.env.refresh()
    const config = await this.state.reloadConfig()
    const records = await this.state.listInstances()
    const pinnedSet = new Set(config?.pinnedInstanceIds ?? [])
    const heartbeatMs = config?.settings?.heartbeatMs ?? 10000
    const liveById = new Map(records.map((record) => [record.id, isRecordLive(record, { heartbeatMs })]))
    const gatewaySnapshot = await this.serve.snapshot().catch((error) => ({
      gateway: {
        enabled: false,
        authConfigured: false,
        listen: null,
        running: false,
        authEnforced: false,
        ok: false,
        errorKind: 'snapshot-failed',
        error: String(error?.message ?? error),
        security: null,
        securityAt: null,
      },
      routes: [],
      instancePaths: {},
      primaryRouteId: null,
    }))
    const plan = this.serve.last
    const pathMap = { ...(config?.settings?.instancePaths ?? {}), ...(plan?.paths ?? {}), ...(gatewaySnapshot.instancePaths ?? {}) }
    const secret = config?.secret ?? ''
    const rawRoutes = Array.isArray(plan?.routes) && plan.routes.length
      ? plan.routes
      : (Array.isArray(gatewaySnapshot.routes) ? gatewaySnapshot.routes : [])
    const primaryId = plan?.primaryRouteId ?? gatewaySnapshot.primaryRouteId ?? config?.settings?.primaryRouteId ?? null
    const primaryRoute = rawRoutes.find((route) => route.id === primaryId && route.enabled && route.origin)
      ?? rawRoutes.find((route) => route.enabled && route.origin)
      ?? null
    const primaryOrigin = primaryRoute?.origin ?? plan?.primaryOrigin ?? null
    const helperBase = primaryOrigin ? `${primaryOrigin}${HELPER_BASE_PATH}` : (plan?.helperBase ?? null)
    const host = primaryOrigin ? new URL(primaryOrigin).hostname : null
    const trustPort = primaryOrigin ? Number(new URL(primaryOrigin).port || 443) : 443
    const startup = this.ctx.get?.('webStartup')
    const liveTrust = host ? liveTrustStatus(this.ctx, host, trustPort) : null
    const declaredTrust = host ? isTrustConfigured(startup, host, trustPort) : null
    const trust = liveTrust ?? declaredTrust
    const safePermanent = (base, instanceId = null) => {
      try {
        return base && secret ? permanentUrl(base, secret, instanceId) : null
      } catch {
        return null
      }
    }

    const routes = rawRoutes.map((route) => {
      const base = route.origin ? `${route.origin}${HELPER_BASE_PATH}` : null
      const instanceLinks = Object.fromEntries(records.filter((record) => pinnedSet.has(record.id)).map((record) => {
        const value = record.routes?.[route.id] ?? null
        return [record.id, {
          path: pathMap[record.id] ?? record.path ?? null,
          accessUrl: value?.accessUrl ?? null,
          permanentUrl: safePermanent(base, record.id),
          qr: value?.accessUrl ? safeQr(value.accessUrl) : null,
        }]
      }))
      const permanent = safePermanent(base)
      return {
        id: route.id,
        provider: route.provider,
        kind: route.kind,
        label: route.label ?? route.id,
        enabled: route.enabled === true,
        primary: route.id === primaryId,
        public: route.kind !== 'tailscale' || route.provider === 'tailscale-funnel',
        origin: route.origin ?? null,
        helperBase: base,
        permanentUrl: permanent,
        qr: permanent ? safeQr(permanent) : null,
        error: route.error ?? null,
        snippet: routeSnippet(route, gatewaySnapshot.gateway?.listen),
        instances: instanceLinks,
      }
    })

    const setupReasons = []
    const setupDetails = {}
    const optionalReasons = []
    const optionalDetails = {}
    const noteReason = (kind, message) => {
      if (!kind) return
      setupReasons.push(kind)
      if (message && !setupDetails[kind]) setupDetails[kind] = String(message)
    }
    const noteOptional = (kind, message) => {
      if (!kind) return
      optionalReasons.push(kind)
      if (message && !optionalDetails[kind]) optionalDetails[kind] = String(message)
    }
    const externalPrimary = primaryRoute?.kind === 'external'
    const bindHost = String(this.ctx.webServer?.host ?? '')
    if (bindHost && !isLoopbackHostname(bindHost)) {
      noteReason(
        'dsh-not-loopback',
        `DSH 监听在 ${bindHost}，不是回环地址；公网可能绕过网关直接访问 DSH。请让 DSH 只监听 127.0.0.1 或 ::1。`,
      )
    }
    if (gatewaySnapshot.gateway?.errorKind === 'snapshot-failed') {
      noteReason('gateway-config-invalid', `无法读取内置网关状态：${gatewaySnapshot.gateway.error ?? '未知错误'}`)
    } else if (!gatewaySnapshot.gateway?.enabled) {
      noteReason('gateway-disabled', '内置网关已禁用，公网入口不会工作。')
    } else if (!gatewaySnapshot.gateway?.authConfigured) {
      noteReason('gateway-auth-missing', '内置网关还没有设置访问密码，公网入口不会放行。请在“内置网关”卡片设置密码并保存。')
    } else if (!gatewaySnapshot.gateway?.running) {
      const supervisor = gatewaySnapshot.gateway?.supervisor
      if (supervisor?.errorKind && supervisor.errorKind !== 'gateway-not-running') {
        noteReason(supervisor.errorKind, supervisor.error)
      } else {
        noteReason(gatewaySnapshot.gateway?.errorKind ?? 'gateway-not-running', gatewaySnapshot.gateway?.error)
      }
    } else if (gatewaySnapshot.gateway?.errorKind === 'gateway-auth-bypass') {
      noteReason('gateway-auth-bypass', gatewaySnapshot.gateway?.error)
    }
    for (const error of plan?.errors ?? []) {
      if (!error?.kind) continue
      if (externalPrimary && OPTIONAL_TAILSCALE_ERRORS.has(error.kind)) {
        noteOptional(error.kind, error.message)
        continue
      }
      noteReason(error.kind, error.message)
    }
    // 有具体的网关启动原因时，不再重复显示笼统的“未运行”。
    const specificGatewayReason = Object.keys(setupDetails).find((kind) => (
      kind.startsWith('gateway-') && kind !== 'gateway-not-running'
    ))
    if (specificGatewayReason) {
      delete setupDetails['gateway-not-running']
      for (let index = setupReasons.length - 1; index >= 0; index -= 1) {
        if (setupReasons[index] === 'gateway-not-running') setupReasons.splice(index, 1)
      }
    }
    if (host && trust === false) {
      noteReason('trusted-host-missing', `DSH 还没有信任 ${host}，浏览器会收到 403。可点“自动写入 trusted-host”，或按下面的命令重启 DSH。`)
    }
    if (host && trust === null) {
      noteReason('trust-unknown', `无法确认 DSH 是否信任 ${host}。请检查 profile 里的 connection.trustedHosts。`)
    }
    const launchCommand = host && trust === false
      ? buildLaunchCommand({ profile: this.instance.profile, argv: process.argv, host })
      : null

    const instances = records.map((record) => {
      const path = pathMap[record.id] ?? record.path ?? null
      const permanent = safePermanent(helperBase, record.id)
      const pinned = pinnedSet.has(record.id)
      const instanceRoutes = routes.map((route) => ({
        routeId: route.id,
        provider: route.provider,
        label: route.label,
        origin: route.origin,
        accessUrl: record.routes?.[route.id]?.accessUrl ?? null,
        permanentUrl: route.helperBase ? safePermanent(route.helperBase, record.id) : null,
      }))
      return {
        id: record.id,
        key: record.key ?? `${record.profile}:${record.dshPort}`,
        name: config?.instanceNames?.[record.id] ?? record.name ?? record.id,
        current: record.id === this.instance.id,
        pinned,
        profile: record.profile,
        cwd: record.cwd,
        pid: record.pid,
        online: liveById.get(record.id) === true,
        state: record.state,
        activeSessions: liveById.get(record.id) ? (record.sessions?.activeSessions ?? 0) : 0,
        liveSessions: liveById.get(record.id) ? (record.sessions?.liveSessions ?? 0) : 0,
        lastActivityAt: record.sessions?.lastActivityAt ?? null,
        dshPort: record.dshPort,
        path,
        httpsPort: null,
        origin: primaryOrigin,
        accessUrl: pinned ? record.accessUrl ?? null : null,
        accessError: record.accessError ?? null,
        permanentUrl: pinned ? permanent : null,
        routes: instanceRoutes,
        serve: { configured: Boolean(pinned && record.accessUrl), error: record.accessError ?? null, targetPort: record.dshPort },
        qr: {
          permanent: pinned && permanent ? safeQr(permanent) : null,
          direct: pinned && record.accessUrl ? safeQr(record.accessUrl) : null,
        },
      }
    }).sort((a, b) => {
      const pinnedDelta = Number(b.pinned) - Number(a.pinned)
      if (pinnedDelta) return pinnedDelta
      return String(a.name).localeCompare(String(b.name))
    })

    // 已固定且在线（或当前进程）的实例没有可用访问链接时，顶部状态不能显示“全部就绪”。
    const linkProblems = instances.filter((instance) => (
      instance.pinned && (instance.online || instance.current) && !instance.accessUrl
    ))
    if (linkProblems.length) {
      setupReasons.push('access-link-error')
      setupDetails['access-link-error'] = linkProblems
        .map((instance) => `${instance.name}：${instance.accessError || '访问链接尚未生成'}`)
        .join('\n')
    }

    const foreign = await this.discover({ selfPort: this.ctx.webServer.port }).catch(() => [])
    const knownPorts = new Set(records.map((record) => record.dshPort))
    const foreignInstances = foreign
      .filter((item) => item.port && !knownPorts.has(item.port) && item.port !== this.ctx.webServer.port)
      .map((item) => ({ ...item, pluginInstalled: false }))

    const supervisor = gatewaySnapshot.gateway?.supervisor
    const helperInfo = {
      running: gatewaySnapshot.gateway?.running === true,
      healthy: gatewaySnapshot.gateway?.ok === true,
      pid: supervisor?.pid ?? null,
      port: gatewaySnapshot.gateway?.listen ?? null,
      version: supervisor?.version ?? null,
      startedAt: supervisor?.startedAt ?? null,
      error: gatewaySnapshot.gateway?.error ?? supervisor?.error ?? null,
      integrated: true,
      autoStart: false,
      origin: helperBase,
      basePath: HELPER_BASE_PATH,
      logTail: (supervisor?.logTail ?? []).map((line) => redactSecrets(truncate(line, 400))),
    }

    return {
      v: 2,
      environment,
      gateway: {
        ...gatewaySnapshot.gateway,
        configPath: gatewaySnapshot.gateway?.configPath ?? null,
        ready: Boolean(plan?.available),
        primaryOrigin,
        helperBase,
        routes: routes.length,
        adminAllowed: localAdmin,
      },
      securityAlerts: await this.readSecurityAlerts(),
      machine: {
        id: config?.machineId ?? null,
        label: config?.label ?? null,
        secretRotatedAt: config?.secretRotatedAt ?? null,
        defaultInstanceId: config?.defaultInstanceId ?? null,
        pinnedInstanceIds: config?.pinnedInstanceIds ?? [],
        pinnedInitializedAt: config?.pinnedInitializedAt ?? null,
        tailnetHost: host,
        stateDir: this.state.displayDir(),
      },
      helper: helperInfo,
      routes,
      setup: {
        required: setupReasons.length > 0,
        reasons: [...new Set(setupReasons)],
        details: setupDetails,
        optional: [...new Set(optionalReasons)],
        optionalDetails,
        trust,
        canAutoTrust: Boolean(this.ctx.get?.('configEditor')),
        trustPatch: host && trust === false ? trustPatchSnippet(host) : null,
        launchCommand,
        tailnetHost: host,
        gateway: gatewaySnapshot.gateway,
      },
      currentInstanceId: this.instance.id,
      instances,
      foreignInstances,
      autostart: await this.autostart.status().catch((error) => ({
        supported: false,
        platform: process.platform,
        note: String(error?.message ?? error),
        gateway: null,
        instances: {},
      })),
    }
  }
}

function requireId(value) {
  const id = String(value ?? '')
  if (!/^[a-f0-9]{6,64}$/i.test(id)) throw new Error('invalid instance id')
  return id
}

function safeQr(value) {
  try {
    return makeQr(value)
  } catch {
    return null
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8') || '{}'
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

/** 为公网方式生成可直接粘贴的配置片段，凭据用占位符。 */
function routeSnippet(route, listen) {
  const port = Number(String(listen ?? '').split(':').pop()) || 39770
  const target = `http://127.0.0.1:${port}`
  if (route.provider === 'cloudflare-tunnel') {
    return [
      'ingress:',
      '  - hostname: dsh.example.com',
      `    service: ${target}`,
      '  - service: http_status:404',
    ].join('\n')
  }
  if (route.provider === 'trycloudflare') {
    return `cloudflared tunnel --url ${target}`
  }
  if (route.provider === 'frp') {
    return [
      '[[proxies]]',
      'name = "dsh"',
      'type = "https"',
      'customDomains = ["dsh.example.com"]',
      '[proxies.plugin]',
      'type = "https2http"',
      `localAddr = "127.0.0.1:${port}"`,
      'crtPath = "<证书 fullchain.pem>"',
      'keyPath = "<证书 privkey.pem>"',
      '# 不要写 hostHeaderRewrite = "127.0.0.1"',
    ].join('\n')
  }
  return null
}

export { STATE_PATH, ACTION_PATH, routeSnippet }
