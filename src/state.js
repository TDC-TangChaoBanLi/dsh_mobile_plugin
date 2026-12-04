/**
 * Durable plugin state under the machine-global state directory. Every JSON
 * document is written atomically; instance records use one file per instance so
 * concurrent DSH processes never rewrite each other's record.
 */
import { promises as fs } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import { normalizeManual } from './manual.js'
import { defaultGateway, defaultRoutes, normalizeGateway, normalizeRoutes } from './routes.js'
import {
  appendJsonLine,
  ensureDir,
  nowIso,
  randomId,
  randomSecret,
  readJson,
  readLines,
  resolveStateDir,
  withFileLock,
  writeJsonAtomic,
} from './util.js'

const CONFIG_FILE = 'config.json'
const SERVE_FILE = 'serve.json'
const HELPER_FILE = 'helper.json'
const AUTOSTART_FILE = 'autostart.json'
const EVENTS_FILE = 'events.jsonl'

export function defaultConfig({ label = hostname() } = {}) {
  return {
    v: 1,
    machineId: randomId(),
    secret: randomSecret(),
    label,
    createdAt: nowIso(),
    secretRotatedAt: null,
    defaultInstanceId: null,
    instanceNames: {},
    instanceOrder: [],
    ports: {
      helperHttp: 39765,
      helperHttps: null,
      instances: {},
    },
    settings: {
      autoStartHelper: true,
      heartbeatMs: 10000,
      preferredHelperHttpsPorts: [443, 8443, 10000],
      tailscaleBin: null,
      manual: normalizeManual(null),
      gateway: defaultGateway(),
      routes: defaultRoutes(),
      instancePaths: {},
      helperBasePath: '/dsh/v1/p',
    },
  }
}

export class StateStore {
  constructor(options = {}) {
    this.home = options.home ?? homedir()
    this.dir = resolveStateDir(this.home, options.dir ?? process.env.DSH_MOBILE_STATE_DIR)
    this.label = options.label ?? hostname()
    this.config = null
    this._configLoaded = false
  }

  get eventsPath() {
    return join(this.dir, EVENTS_FILE)
  }

  get instancesDir() {
    return join(this.dir, 'instances')
  }

  get locksDir() {
    return join(this.dir, 'locks')
  }

  displayDir() {
    return this.dir.startsWith(this.home) ? `~${this.dir.slice(this.home.length)}` : this.dir
  }

  async init() {
    await ensureDir(this.dir, 0o700)
    await ensureDir(this.instancesDir, 0o700)
    await ensureDir(this.locksDir, 0o700)
    await this.loadConfig()
    await this.rotateEventsIfNeeded()
    return this
  }

  async loadConfig() {
    if (this._configLoaded && this.config) return this.config
    const path = join(this.dir, CONFIG_FILE)
    let loaded
    try {
      loaded = await readJson(path)
    } catch (error) {
      // Keep the broken document for diagnosis instead of silently losing a
      // pairing secret, then start a fresh one so the plugin still runs.
      const backup = `${path}.corrupt-${Date.now()}`
      await fs.rename(path, backup).catch(() => {})
      loaded = undefined
    }
    const base = defaultConfig({ label: this.label })
    this.config = normalizeConfig(loaded, base)
    this._configLoaded = true
    await writeJsonAtomic(path, this.config)
    return this.config
  }

  async reloadConfig() {
    this._configLoaded = false
    this.config = null
    return this.loadConfig()
  }

  async saveConfig() {
    await writeJsonAtomic(join(this.dir, CONFIG_FILE), this.config)
    return this.config
  }

  async updateConfig(mutator) {
    const next = await mutator(structuredClone(this.config))
    this.config = normalizeConfig(next, defaultConfig({ label: this.label }))
    await this.saveConfig()
    return this.config
  }

  async listInstances() {
    let names = []
    try {
      names = await fs.readdir(this.instancesDir)
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const record = await readJson(join(this.instancesDir, name))
        if (record && typeof record === 'object' && record.id) records.push(record)
      } catch {
        // A truncated record is ignored; the owner rewrites it on next heartbeat.
      }
    }
    records.sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
    return records
  }

  async getInstance(id) {
    return readJson(join(this.instancesDir, `${id}.json`), null)
  }

  async saveInstance(record) {
    const next = { ...record, updatedAt: nowIso() }
    await writeJsonAtomic(join(this.instancesDir, `${record.id}.json`), next)
    return next
  }

  async removeInstance(id) {
    await fs.rm(join(this.instancesDir, `${id}.json`), { force: true })
  }

  async loadServe() {
    return readJson(join(this.dir, SERVE_FILE), { v: 1, owned: [], updatedAt: null })
  }

  async saveServe(value) {
    const next = { ...value, v: 1, updatedAt: nowIso() }
    await writeJsonAtomic(join(this.dir, SERVE_FILE), next)
    return next
  }

  async withServeLock(fn) {
    return withFileLock(join(this.locksDir, 'serve.lock'), 20000, fn)
  }

  /**
   * 让共享同一状态目录的所有 DSH 实例串行启动 helper。
   * 没有这把锁时，两个实例可能同时选中同一个空闲端口，并在各自的 helper
   * 公布实际端口之前互相覆盖。
   */
  async withHelperLock(fn) {
    return withFileLock(join(this.locksDir, 'helper.lock'), 30000, fn)
  }

  /** 机器级网关进程锁；多个 DSH 实例共享同一个网关。 */
  async withGatewayLock(fn) {
    return withFileLock(join(this.locksDir, 'gateway.lock'), 30000, fn)
  }

  async loadHelperState() {
    return readJson(join(this.dir, HELPER_FILE), null)
  }

  async saveHelperState(value) {
    return writeJsonAtomic(join(this.dir, HELPER_FILE), value)
  }

  async clearHelperState() {
    await fs.rm(join(this.dir, HELPER_FILE), { force: true })
  }

  async loadGatewayState() {
    return readJson(join(this.dir, 'gateway.pid'), null)
  }

  async saveGatewayState(value) {
    return writeJsonAtomic(join(this.dir, 'gateway.pid'), value)
  }

  async clearGatewayState() {
    await fs.rm(join(this.dir, 'gateway.pid'), { force: true })
  }

  async loadAutostart() {
    return readJson(join(this.dir, AUTOSTART_FILE), { v: 1, helper: null, instances: {} })
  }

  async saveAutostart(value) {
    const next = { ...value, v: 1, updatedAt: nowIso() }
    await writeJsonAtomic(join(this.dir, AUTOSTART_FILE), next)
    return next
  }

  async appendEvent(event) {
    const next = {
      v: 1,
      id: event.id ?? randomId(),
      at: event.at ?? nowIso(),
      type: String(event.type),
      machineId: this.config.machineId,
      instanceId: event.instanceId ?? null,
      instanceName: event.instanceName ?? null,
      sessionId: event.sessionId ?? null,
      reason: event.reason ?? null,
      toolName: event.toolName ?? null,
    }
    await appendJsonLine(this.eventsPath, next)
    return next
  }

  async readEventsSince(since, limit = 200) {
    const lines = await readLines(this.eventsPath, 5 * 1024 * 1024)
    const threshold = since ? Date.parse(since) : Number.NEGATIVE_INFINITY
    const events = []
    for (const line of lines) {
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

  async recentEvents(limit = 200) {
    const lines = await readLines(this.eventsPath, 5 * 1024 * 1024)
    const events = []
    for (const line of lines) {
      try {
        const event = JSON.parse(line)
        if (event && typeof event === 'object') events.push(event)
      } catch {
        // Skip a partially written line.
      }
    }
    return events.slice(-limit)
  }

  async rotateEventsIfNeeded(maxBytes = 5 * 1024 * 1024) {
    try {
      const stat = await fs.stat(this.eventsPath)
      if (stat.size <= maxBytes) return false
      await fs.rename(this.eventsPath, join(this.dir, 'events.1.jsonl'))
      return true
    } catch {
      return false
    }
  }

  async rotateSecret() {
    const secret = randomSecret()
    await this.updateConfig((config) => ({
      ...config,
      secret,
      secretRotatedAt: nowIso(),
    }))
    return secret
  }

  async removeAllData() {
    if (!this.dir || this.dir === '/' || this.dir === this.home) {
      throw new Error('refusing to remove an unsafe state directory')
    }
    await fs.rm(this.dir, { recursive: true, force: true })
  }
}

function normalizeConfig(value, base) {
  if (!value || typeof value !== 'object') return base
  const ports = value.ports && typeof value.ports === 'object' ? value.ports : {}
  const settings = value.settings && typeof value.settings === 'object' ? value.settings : {}
  return {
    ...base,
    ...value,
    v: 1,
    machineId: typeof value.machineId === 'string' && value.machineId ? value.machineId : base.machineId,
    secret: typeof value.secret === 'string' && value.secret.length >= 20 ? value.secret : base.secret,
    label: typeof value.label === 'string' && value.label.trim() ? value.label : base.label,
    defaultInstanceId: value.defaultInstanceId ?? null,
    instanceNames: value.instanceNames && typeof value.instanceNames === 'object' ? value.instanceNames : {},
    instanceOrder: Array.isArray(value.instanceOrder) ? value.instanceOrder.filter((id) => typeof id === 'string') : [],
    ports: {
      helperHttp: Number.isInteger(ports.helperHttp) ? ports.helperHttp : base.ports.helperHttp,
      helperHttps: Number.isInteger(ports.helperHttps) ? ports.helperHttps : null,
      instances: ports.instances && typeof ports.instances === 'object' ? ports.instances : {},
    },
    settings: {
      ...base.settings,
      ...settings,
      preferredHelperHttpsPorts: Array.isArray(settings.preferredHelperHttpsPorts) && settings.preferredHelperHttpsPorts.length
        ? settings.preferredHelperHttpsPorts.filter(Number.isInteger)
        : base.settings.preferredHelperHttpsPorts,
      manual: normalizeManual(settings.manual),
      gateway: normalizeGateway(settings.gateway),
      routes: normalizeRoutes(settings.routes, normalizeManual(settings.manual)),
      instancePaths: settings.instancePaths && typeof settings.instancePaths === 'object'
        ? Object.fromEntries(Object.entries(settings.instancePaths).filter(([id, path]) => (
          /^[a-f0-9]{6,64}$/i.test(id) && /^v[1-9][0-9]{0,2}$/.test(String(path))
        )))
        : {},
      helperBasePath: String(settings.helperBasePath ?? '/dsh/v1/p'),
    },
  }
}

export { CONFIG_FILE, SERVE_FILE, HELPER_FILE, AUTOSTART_FILE, EVENTS_FILE }
