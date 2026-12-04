/**
 * Authenticated management routes used only by the plugin's Settings page on
 * the DSH origin. Every request passes DSH's Host/Origin and browser-cookie
 * admission first; the helper and Tailscale are the only external systems.
 */
import { buildLaunchCommand, isTrustConfigured, permanentUrl } from './links.js'
import { normalizeManual, normalizeManualHost, normalizeManualPort } from './manual.js'
import { makeQr } from './qr.js'
import { normalizeRoute } from './routes.js'
import { addTrustedHost, liveTrustStatus, trustPatchSnippet } from './trust.js'
import { redactSecrets, truncate } from './util.js'

const STATE_PATH = '/dsh-mobile/api/state'
const ACTION_PATH = '/dsh-mobile/api/action'
const MAX_BODY = 64 * 1024

export class PluginApi {
  constructor(deps) {
    this.ctx = deps.ctx
    this.state = deps.state
    this.env = deps.env
    this.helper = deps.helper
    this.serve = deps.serve
    this.autostart = deps.autostart
    this.instance = deps.instance
    this.events = deps.events
    this.reconcile = deps.reconcile
    this.discover = deps.discover ?? (async () => [])
    this.logger = deps.logger ?? console
  }

  register() {
    const stateRoute = this.ctx.webServer.register({
      kind: 'exact',
      path: STATE_PATH,
      handler: (req, res) => {
        void this.handleState(req, res)
      },
    })
    const actionRoute = this.ctx.webServer.register({
      kind: 'exact',
      path: ACTION_PATH,
      handler: (req, res) => {
        void this.handleAction(req, res)
      },
    })
    return () => {
      stateRoute()
      actionRoute()
    }
  }

  rejected(req, res) {
    const rejection = this.ctx.connection?.requestRejection?.(req)
    if (rejection === undefined) return false
    res.writeHead(rejection, { 'cache-control': 'no-store' })
    res.end()
    return true
  }

  async handleState(req, res) {
    if (this.rejected(req, res)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
      return
    }
    try {
      const state = await this.buildState()
      sendJson(res, 200, { ok: true, state })
    } catch (error) {
      this.logger.error?.(`[dsh-mobile] state failed: ${redactSecrets(error?.stack ?? error)}`)
      sendJson(res, 500, { ok: false, error: { code: 'state-failed', message: String(error?.message ?? error) } })
    }
  }

  async handleAction(req, res) {
    if (this.rejected(req, res)) return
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
      const result = await this.runAction(action, body ?? {})
      if (result?.deleted) {
        sendJson(res, 200, { ok: true, deleted: true })
        return
      }
      const state = await this.buildState()
      sendJson(res, 200, { ok: true, result: result ?? null, state })
    } catch (error) {
      this.logger.warn?.(`[dsh-mobile] action ${action} failed: ${redactSecrets(error?.message ?? error)}`)
      sendJson(res, 400, { ok: false, error: { code: 'action-failed', message: String(error?.message ?? error) } })
    }
  }

  async runAction(action, body) {
    switch (action) {
      case 'refresh': {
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
        await this.state.updateConfig((config) => ({
          ...config,
          settings: { ...config.settings, tailscaleBin: raw || null },
        }))
        this.env.setTailscaleBin(raw || null)
        await this.env.refresh({ force: true })
        await this.reconcile()
        return { tailscaleBin: this.env.bin ?? null }
      }
      case 'restart-helper': {
        await this.state.updateConfig((config) => ({
          ...config,
          settings: { ...config.settings, autoStartHelper: true },
        }))
        await this.helper.restart()
        return { helper: await this.helper.status() }
      }
      case 'stop-helper': {
        await this.state.updateConfig((config) => ({
          ...config,
          settings: { ...config.settings, autoStartHelper: false },
        }))
        await this.helper.stop()
        return { helper: await this.helper.status() }
      }
      case 'regenerate-secret': {
        await this.state.rotateSecret()
        return { rotatedAt: new Date().toISOString() }
      }
      case 'rename-machine': {
        const label = String(body.label ?? '').trim()
        if (!label || label.length > 80) throw new Error('机器名称需为 1–80 个字符')
        await this.state.updateConfig((config) => ({ ...config, label }))
        return { label }
      }
      case 'rename-instance': {
        const id = requireId(body.instanceId)
        const name = String(body.name ?? '').trim()
        if (!name || name.length > 80) throw new Error('实例名称需为 1–80 个字符')
        await this.state.updateConfig((config) => ({
          ...config,
          instanceNames: { ...config.instanceNames, [id]: name },
        }))
        await this.instance.write()
        return { id, name }
      }
      case 'set-default-instance': {
        const id = body.instanceId ? requireId(body.instanceId) : null
        await this.state.updateConfig((config) => ({ ...config, defaultInstanceId: id }))
        return { defaultInstanceId: id }
      }
      case 'save-gateway': {
        const result = await this.serve.setGateway({
          listen: body.listen,
          user: body.user,
          password: body.password,
        })
        if (!result.ok) throw new Error(result.error)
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
        if (route.kind === 'external' && !route.publicOrigin) {
          throw new Error('公网地址必须是 https://主机名[:端口]，不能带路径或查询参数')
        }
        const duplicate = (this.state.config?.settings?.routes ?? []).find((item) => (
          item.id !== route.id && item.enabled === true && item.kind === 'external'
          && item.publicOrigin === route.publicOrigin && route.kind === 'external'
        ))
        if (duplicate) throw new Error('这个公网地址已经被另一个入口使用')
        await this.state.updateConfig((config) => {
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
        await this.state.updateConfig((config) => ({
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
        await this.state.updateConfig((config) => ({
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
        await this.state.updateConfig((config) => ({
          ...config,
          settings: { ...config.settings, primaryRouteId: id },
        }))
        await this.reconcile()
        await this.instance.write()
        return { id }
      }
      case 'save-manual': {
        const enabled = body.enabled === true
        const host = normalizeManualHost(body.host)
        const helperHttpsPort = normalizeManualPort(body.helperHttpsPort)
        const instanceHttpsPort = normalizeManualPort(body.instanceHttpsPort)
        if (enabled && !host) throw new Error('请填写公网主机名，例如 host.tailnet.ts.net')
        if (enabled && helperHttpsPort === null) throw new Error('请填写 helper 的 HTTPS 端口')
        if (enabled && instanceHttpsPort === null) throw new Error('请填写当前实例的 HTTPS 端口')
        if (enabled && helperHttpsPort === instanceHttpsPort) throw new Error('helper 和实例不能使用同一个 HTTPS 端口')
        await this.state.updateConfig((config) => {
          const current = normalizeManual(config.settings?.manual)
          const instanceHttpsPorts = instanceHttpsPort === null
            ? current.instanceHttpsPorts
            : { ...current.instanceHttpsPorts, [this.instance.id]: instanceHttpsPort }
          return {
            ...config,
            settings: {
              ...config.settings,
              manual: { enabled, host, helperHttpsPort, instanceHttpsPorts },
            },
          }
        })
        await this.reconcile()
        await this.instance.write()
        return { manual: normalizeManual(this.state.config?.settings?.manual) }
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
        if (target === 'helper') {
          return await this.autostart.enableHelper({
            helperPath: this.helper.helperPath,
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
        if (target === 'helper') return await this.autostart.disableHelper()
        if (target === 'instance') return await this.autostart.disableInstance(this.instance.id)
        throw new Error('unknown autostart target')
      }
      case 'cleanup': {
        if (body.confirm !== true) throw new Error('cleanup requires confirm=true')
        await this.serve.supervisor?.stop().catch(() => {})
        await this.helper.stop()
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

  async buildState() {
    const environment = await this.env.refresh()
    const config = this.state.config
    const records = await this.state.listInstances()
    const helperStatus = await this.helper.status()
    const helperHealthy = helperStatus.running ? await this.helper.healthy() : false
    const helperLive = helperHealthy ? await this.fetchHelperStatus(config) : null
    const manual = normalizeManual(config?.settings?.manual)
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
      },
      routes: [],
      instancePaths: {},
      primaryRouteId: null,
      helperBasePath: '/dsh/v1/p',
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
    const helperBase = primaryOrigin ? `${primaryOrigin}/dsh/v1/p` : (plan?.helperBase ?? null)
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
      const base = route.origin ? `${route.origin}/dsh/v1/p` : null
      const instanceLinks = Object.fromEntries(records.map((record) => {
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
    if (!helperStatus.running) setupReasons.push('helper-not-running')
    else if (!helperHealthy) setupReasons.push('helper-unreachable')
    if (!gatewaySnapshot.gateway?.authConfigured) setupReasons.push('gateway-auth-missing')
    else if (!gatewaySnapshot.gateway?.running) setupReasons.push('gateway-not-running')
    else if (gatewaySnapshot.gateway?.errorKind === 'gateway-auth-bypass') setupReasons.push('gateway-auth-bypass')
    if (plan?.available === false && gatewaySnapshot.gateway?.errorKind) setupReasons.push(gatewaySnapshot.gateway.errorKind)
    for (const error of plan?.errors ?? []) {
      if (error?.kind) setupReasons.push(error.kind)
    }
    if (host && trust === false) setupReasons.push('trusted-host-missing')
    if (host && trust === null) setupReasons.push('trust-unknown')
    const launchCommand = host && trust === false
      ? buildLaunchCommand({ profile: this.instance.profile, argv: process.argv, host })
      : null

    const helperInstanceById = new Map((helperLive?.instances ?? []).map((item) => [item.id, item]))
    const instances = records.map((record) => {
      const live = helperInstanceById.get(record.id)
      const path = pathMap[record.id] ?? record.path ?? null
      const permanent = safePermanent(helperBase, record.id)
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
        name: config?.instanceNames?.[record.id] ?? record.name ?? record.id,
        current: record.id === this.instance.id,
        profile: record.profile,
        cwd: record.cwd,
        pid: record.pid,
        online: live ? live.online : record.state === 'running',
        state: record.state,
        activeSessions: live?.activeSessions ?? record.sessions?.activeSessions ?? 0,
        liveSessions: live?.liveSessions ?? record.sessions?.liveSessions ?? 0,
        lastActivityAt: live?.lastActivityAt ?? record.sessions?.lastActivityAt ?? null,
        dshPort: record.dshPort,
        path,
        httpsPort: null,
        origin: primaryOrigin,
        accessUrl: record.accessUrl ?? null,
        accessError: record.accessError ?? null,
        permanentUrl: permanent,
        routes: instanceRoutes,
        serve: { configured: Boolean(record.accessUrl), error: record.accessError ?? null, targetPort: record.dshPort },
        qr: {
          permanent: permanent ? safeQr(permanent) : null,
          direct: record.accessUrl ? safeQr(record.accessUrl) : null,
        },
      }
    })

    const foreign = await this.discover({ selfPort: this.ctx.webServer.port }).catch(() => [])
    const knownPorts = new Set(records.map((record) => record.dshPort))
    const foreignInstances = foreign
      .filter((item) => item.port && !knownPorts.has(item.port) && item.port !== this.ctx.webServer.port)
      .map((item) => ({ ...item, pluginInstalled: false }))

    const helperInfo = {
      ...helperStatus,
      healthy: helperHealthy,
      httpsPort: null,
      origin: helperBase,
      basePath: '/dsh/v1/p',
      logTail: (await this.helper.logTail(60)).map((line) => redactSecrets(truncate(line, 400))),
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
      },
      machine: {
        id: config?.machineId ?? null,
        label: config?.label ?? null,
        secretRotatedAt: config?.secretRotatedAt ?? null,
        defaultInstanceId: config?.defaultInstanceId ?? null,
        tailnetHost: host,
        helperOrigin: helperBase,
        permanentUrl: safePermanent(helperBase),
        qr: safePermanent(helperBase) ? safeQr(safePermanent(helperBase)) : null,
        stateDir: this.state.displayDir(),
      },
      helper: helperInfo,
      routes,
      setup: {
        required: setupReasons.length > 0,
        reasons: [...new Set(setupReasons)],
        trust,
        canAutoTrust: Boolean(this.ctx.get?.('configEditor')),
        trustPatch: host && trust === false ? trustPatchSnippet(host) : null,
        launchCommand,
        tailnetHost: host,
        gateway: gatewaySnapshot.gateway,
        serveAvailable: plan?.available ?? false,
        manual: {
          enabled: manual.enabled,
          host: manual.host,
          helperHttpsPort: manual.helperHttpsPort,
          instanceHttpsPort: manual.instanceHttpsPorts[this.instance.id] ?? null,
          helperHttpPort: helperStatus.port,
          dshPort: records.find((record) => record.id === this.instance.id)?.dshPort ?? this.ctx.webServer.port,
          ready: false,
          commands: [],
        },
      },
      currentInstanceId: this.instance.id,
      instances,
      foreignInstances,
      autostart: await this.autostart.status().catch((error) => ({
        supported: false,
        platform: process.platform,
        note: String(error?.message ?? error),
        helper: null,
        instances: {},
      })),
    }
  }

  async fetchHelperStatus(config) {
    if (!this.helper.port || !config?.secret) return null
    try {
      const response = await fetch(`http://127.0.0.1:${this.helper.port}/v1/status`, {
        headers: { authorization: `Bearer ${config.secret}` },
        signal: AbortSignal.timeout(2500),
      })
      if (!response.ok) return null
      return await response.json()
    } catch {
      return null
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
