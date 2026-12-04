/**
 * One record per running DSH instance. The helper reads these files to list
 * instances and to hand out the current token URL; each process writes only its
 * own record, so concurrent DSH instances never race on a shared document.
 */
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { buildTokenUrl, permanentUrl } from './links.js'
import { helperBase, instanceOrigin, routeOrigin } from './routes.js'
import { nowIso, sha256Hex } from './util.js'

export function detectProfile(env = process.env, argv = process.argv) {
  if (env.DSH_PROFILE) return env.DSH_PROFILE
  const args = argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--profile') return args[index + 1] ?? 'unknown'
    if (args[index].startsWith('--profile=')) return args[index].slice('--profile='.length)
  }
  for (const name of ['web', 'desktop', 'tui', 'headless']) {
    if (args.includes(name)) return name
  }
  return 'unknown'
}

export function computeInstanceId({ profile, cwd }) {
  let resolved = cwd
  try {
    resolved = realpathSync(cwd)
  } catch {
    // Keep the given path when realpath is unavailable.
  }
  return sha256Hex(`${profile ?? 'unknown'}\u0000${resolved}`).slice(0, 12)
}

export function defaultInstanceName({ profile, cwd }) {
  const folder = basename(cwd) || 'dsh'
  return profile && profile !== 'unknown' ? `${profile} · ${folder}` : folder
}

export class InstanceReporter {
  constructor(options) {
    this.ctx = options.ctx
    this.state = options.state
    this.env = options.env
    this.metrics = options.metrics ?? (() => ({ activeSessions: 0, liveSessions: 0, lastActivityAt: null }))
    this.logger = options.logger ?? console
    this.profile = options.profile ?? detectProfile()
    this.cwd = options.cwd ?? process.cwd()
    this.id = computeInstanceId({ profile: this.profile, cwd: this.cwd })
    this.startedAt = nowIso()
    this.timer = null
    this.lastRecord = null
    this.running = false
  }

  name() {
    const config = this.state.config
    return config?.instanceNames?.[this.id] ?? defaultInstanceName({ profile: this.profile, cwd: this.cwd })
  }

  async buildRecord() {
    const config = this.state.config
    const environment = await this.env.refresh()
    const routes = Array.isArray(config?.settings?.routes) ? config.settings.routes : []
    const dnsName = environment.tailscale?.dnsName ?? null
    const instancePath = config?.settings?.instancePaths?.[this.id] ?? null
    const started = this.startedAt
    const enabled = routes
      .filter((route) => route.enabled === true)
      .map((route) => ({ ...route, origin: routeOrigin(route, dnsName) }))
      .filter((route) => route.origin)
    const primaryId = config?.settings?.primaryRouteId ?? null
    const primary = enabled.find((route) => route.id === primaryId) ?? enabled[0] ?? null
    const instanceRoutes = {}
    let accessUrl = null
    let accessError = null
    try {
      const authenticated = this.ctx.connection.authenticatedUrl(`http://127.0.0.1:${this.ctx.webServer.port}/`)
      for (const route of enabled) {
        const origin = instanceOrigin(route.origin, instancePath)
        if (!origin) continue
        instanceRoutes[route.id] = {
          origin: route.origin,
          accessUrl: buildTokenUrl(authenticated, route.origin, instancePath),
          permanentUrl: permanentUrl(helperBase(route.origin), config.secret, this.id),
          error: null,
        }
      }
      if (primary && instancePath) {
        accessUrl = buildTokenUrl(authenticated, primary.origin, instancePath)
      } else {
        accessError = 'route-origin-missing'
      }
    } catch (error) {
      accessError = String(error?.message ?? error)
    }
    const startup = this.ctx.get?.('webStartup')
    const webApp = this.ctx.get?.('webApp')
    return {
      v: 1,
      id: this.id,
      name: this.name(),
      profile: this.profile,
      cwd: this.cwd,
      pid: process.pid,
      startedAt: started,
      updatedAt: nowIso(),
      state: this.running ? 'running' : 'stopped',
      dshPort: this.ctx.webServer.port,
      path: instancePath,
      httpsPort: null,
      accessUrl,
      accessError,
      routes: instanceRoutes,
      primaryRouteId: primary?.id ?? null,
      helperBase: primary ? helperBase(primary.origin) : null,
      advertisedUrl: webApp?.getAdvertisedUrl?.() ?? null,
      trustedHosts: startup?.trustedHosts ?? [],
      publicUrl: startup?.publicUrl ?? null,
      tailnetHost: primary?.origin ? new URL(primary.origin).hostname : null,
      sessions: this.metrics(),
    }
  }

  async start() {
    this.running = true
    // Remove records left by an earlier id computation for the same process.
    const records = await this.state.listInstances().catch(() => [])
    for (const record of records) {
      if (record.pid === process.pid && record.id !== this.id) {
        await this.state.removeInstance(record.id).catch(() => {})
      }
    }
    await this.write()
    const interval = this.state.config?.settings?.heartbeatMs ?? 10000
    this.timer = setInterval(() => {
      this.write().catch((error) => this.logger.warn?.(`[dsh-mobile] instance heartbeat failed: ${String(error)}`))
    }, Math.max(2000, interval))
    this.timer.unref?.()
    return this.id
  }

  async write() {
    const record = await this.buildRecord()
    this.lastRecord = record
    await this.state.saveInstance(record)
    return record
  }

  async stop() {
    this.running = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const record = await this.buildRecord().catch(() => null)
    if (record) await this.state.saveInstance({ ...record, state: 'stopped' }).catch(() => {})
    return record
  }

  snapshot() {
    return this.lastRecord
  }
}
