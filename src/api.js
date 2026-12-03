/**
 * Authenticated management routes used only by the plugin's Settings page on
 * the DSH origin. Every request passes DSH's Host/Origin and browser-cookie
 * admission first; the helper and Tailscale are the only external systems.
 */
import { buildLaunchCommand, httpsOrigin, isTrustConfigured, permanentUrl } from './links.js'
import { manualCommands, manualForInstance, normalizeManual, normalizeManualHost, normalizeManualPort } from './manual.js'
import { makeQr } from './qr.js'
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
        const manual = normalizeManual(this.state.config?.settings?.manual)
        const environment = manual.enabled ? null : await this.env.refresh({ force: true })
        const host = manual.enabled ? manual.host : environment.tailscale?.dnsName
        if (!host) throw new Error(manual.enabled ? '手动模式尚未填写公网主机名' : '未检测到 Tailscale 域名，无法写入 trusted-host')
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
        const manual = normalizeManual(this.state.config?.settings?.manual)
        const environment = manual.enabled ? null : await this.env.refresh()
        const host = manual.enabled ? manual.host : environment.tailscale?.dnsName
        if (!host) throw new Error(manual.enabled ? '手动模式尚未填写公网主机名' : '未检测到 Tailscale 域名，无法生成可信启动命令')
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

  async buildState() {
    const environment = await this.env.refresh()
    const config = this.state.config
    const records = await this.state.listInstances()
    const helperStatus = await this.helper.status()
    const helperHealthy = helperStatus.running ? await this.helper.healthy() : false
    const helperLive = helperHealthy ? await this.fetchHelperStatus(config) : null
    const manual = normalizeManual(config?.settings?.manual)
    const currentManual = manualForInstance(manual, this.instance.id)
    const serveSnapshot = await this.serve.snapshot({
      helperPort: helperStatus.port,
      instances: records.map((record) => ({ id: record.id, dshPort: record.dshPort })),
    }).catch((error) => ({
      available: false,
      error: String(error?.message ?? error),
      errorKind: 'snapshot-failed',
      helper: null,
      instances: {},
    }))
    const host = manual.enabled ? currentManual.host : environment.tailscale?.dnsName ?? null
    const helperHttpsPort = manual.enabled
      ? currentManual.helperHttpsPort
      : config?.ports?.helperHttps ?? null
    const adminOrigin = host && helperHttpsPort ? httpsOrigin(host, helperHttpsPort) : null
    const helperPublic = adminOrigin
      ? { url: adminOrigin, permanentUrl: permanentUrl(adminOrigin, config.secret) }
      : null
    const startup = this.ctx.get?.('webStartup')
    const currentRecord = records.find((record) => record.id === this.instance.id) ?? null
    const currentPort = manual.enabled
      ? currentManual.instanceHttpsPort
      : currentRecord?.httpsPort ?? config?.ports?.instances?.[this.instance.id] ?? null
    const liveTrust = host && currentPort ? liveTrustStatus(this.ctx, host, currentPort) : null
    const declaredTrust = host && currentPort ? isTrustConfigured(startup, host, currentPort) : null
    const trust = liveTrust ?? declaredTrust
    const setupReasons = []
    // helper 是访问链路的一部分：它未运行或不可达时，永久入口和 App 配对
    // 都会失败，因此必须反映到顶部接入状态。
    if (!helperStatus.running) setupReasons.push('helper-not-running')
    else if (!helperHealthy) setupReasons.push('helper-unreachable')
    if (manual.enabled) {
      if (!currentManual.host) setupReasons.push('manual-host-missing')
      if (currentManual.helperHttpsPort === null) setupReasons.push('manual-helper-port-missing')
      if (currentManual.instanceHttpsPort === null) setupReasons.push('manual-instance-port-missing')
      if (currentManual.helperHttpsPort !== null && currentManual.helperHttpsPort === currentManual.instanceHttpsPort) {
        setupReasons.push('manual-port-conflict')
      }
    } else {
      if (!environment.tailscale?.installed) setupReasons.push('tailscale-missing')
      else if (!environment.tailscale?.running) setupReasons.push('tailscale-not-running')
      else if (!host) setupReasons.push('tailnet-dns-missing')
      if (serveSnapshot.available === false) setupReasons.push(serveSnapshot.errorKind ?? 'serve-unavailable')
      for (const error of this.serve.last?.errors ?? []) {
        if (error?.kind) setupReasons.push(error.kind)
      }
    }
    if (host && trust === false) setupReasons.push('trusted-host-missing')
    if (host && trust === null) setupReasons.push('trust-unknown')
    const launchCommand = host && trust === false
      ? buildLaunchCommand({ profile: this.instance.profile, argv: process.argv, host })
      : null

    const helperInstanceById = new Map((helperLive?.instances ?? []).map((item) => [item.id, item]))
    const instances = records.map((record) => {
      const live = helperInstanceById.get(record.id)
      const httpsPort = manual.enabled
        ? manual.instanceHttpsPorts[record.id] ?? null
        : config?.ports?.instances?.[record.id] ?? record.httpsPort ?? null
      const instanceOrigin = host && httpsPort ? httpsOrigin(host, httpsPort) : null
      const instancePermanent = adminOrigin && config?.secret
        ? permanentUrl(adminOrigin, config.secret, record.id)
        : null
      const directUrl = record.accessUrl ?? null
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
        httpsPort,
        origin: instanceOrigin,
        accessUrl: directUrl,
        accessError: record.accessError ?? null,
        permanentUrl: instancePermanent,
        serve: serveSnapshot.instances?.[record.id] ?? null,
        qr: {
          permanent: instancePermanent ? safeQr(instancePermanent) : null,
          direct: directUrl ? safeQr(directUrl) : null,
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
      httpsPort: helperHttpsPort,
      origin: adminOrigin,
      logTail: (await this.helper.logTail(60)).map((line) => redactSecrets(truncate(line, 400))),
    }

    return {
      v: 1,
      environment,
      machine: {
        id: config?.machineId ?? null,
        label: config?.label ?? null,
        secretRotatedAt: config?.secretRotatedAt ?? null,
        defaultInstanceId: config?.defaultInstanceId ?? null,
        tailnetHost: host,
        helperOrigin: adminOrigin,
        permanentUrl: helperPublic?.permanentUrl ?? null,
        qr: helperPublic?.permanentUrl ? safeQr(helperPublic.permanentUrl) : null,
        stateDir: this.state.displayDir(),
      },
      helper: helperInfo,
      setup: {
        required: setupReasons.length > 0,
        reasons: [...new Set(setupReasons)],
        trust,
        canAutoTrust: Boolean(this.ctx.get?.('configEditor')),
        trustPatch: host && trust === false ? trustPatchSnippet(host) : null,
        launchCommand,
        tailnetHost: host,
        serveAvailable: serveSnapshot.available,
        manual: {
          enabled: manual.enabled,
          host: currentManual.host,
          helperHttpsPort: currentManual.helperHttpsPort,
          instanceHttpsPort: currentManual.instanceHttpsPort,
          helperHttpPort: helperStatus.port,
          dshPort: currentRecord?.dshPort ?? this.ctx.webServer.port,
          ready: currentManual.ready,
          commands: manualCommands(manual, this.instance.id, helperStatus.port, currentRecord?.dshPort ?? this.ctx.webServer.port),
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

export { STATE_PATH, ACTION_PATH }
