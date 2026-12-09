/**
 * Durable plugin state under the machine-global state directory. Every JSON
 * document is written atomically; instance records use one file per instance so
 * concurrent DSH processes never rewrite each other's record.
 *
 * Configuration mutations are serialized with a machine-level lock because
 * several DSH instances share the same state directory and each one has its own
 * in-memory copy of config.json.
 */
import { promises as fs } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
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
const INSTANCE_ID = /^[a-f0-9]{6,64}$/i
const MAX_ALIASES = 64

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
    pinnedInstanceIds: [],
    pinnedInitializedAt: null,
    instanceAliases: {},
    settings: {
      heartbeatMs: 10000,
      tailscaleBin: null,
      gateway: defaultGateway(),
      routes: defaultRoutes(),
      instancePaths: {},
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
    } catch {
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

  /**
   * Re-read config.json under the machine-level config lock, apply a mutation,
   * and write it back. This prevents two DSH instances from overwriting each
   * other's pin/path/name changes.
   */
  async mutateConfig(mutator) {
    return withFileLock(join(this.locksDir, 'config.lock'), 15000, async () => {
      this._configLoaded = false
      this.config = null
      await this.loadConfig()
      const next = await mutator(structuredClone(this.config))
      this.config = normalizeConfig(next, defaultConfig({ label: this.label }))
      await this.saveConfig()
      return this.config
    })
  }

  async updateConfig(mutator) {
    return this.mutateConfig(mutator)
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

  /** Serialize startup migration across several DSH instances. */
  async withMigrationLock(fn) {
    return withFileLock(join(this.locksDir, 'migrate.lock'), 20000, fn)
  }

  /** Machine-level gateway process lock; multiple DSH instances share one gateway. */
  async withGatewayLock(fn) {
    return withFileLock(join(this.locksDir, 'gateway.lock'), 30000, fn)
  }

  /** Legacy helper state, kept so upgrades can stop and remove the old process. */
  async loadHelperState() {
    return readJson(join(this.dir, HELPER_FILE), null)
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
    return readJson(join(this.dir, AUTOSTART_FILE), { v: 1, gateway: null, helper: null, instances: {} })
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
      machineId: this.config?.machineId ?? null,
      instanceId: event.instanceId ?? null,
      instanceName: event.instanceName ?? null,
      sessionId: event.sessionId ?? null,
      reason: event.reason ?? null,
      toolName: event.toolName ?? null,
      detail: typeof event.detail === 'string' ? event.detail : null,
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
    await this.mutateConfig((config) => ({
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
  const { ports: _legacyPorts, settings: rawSettings, ...rest } = value
  const settings = rawSettings && typeof rawSettings === 'object' ? rawSettings : {}
  const idList = (input) => (Array.isArray(input) ? input.filter((id) => typeof id === 'string' && INSTANCE_ID.test(id)) : [])
  const instanceNames = {}
  if (value.instanceNames && typeof value.instanceNames === 'object') {
    for (const [id, name] of Object.entries(value.instanceNames)) {
      if (!INSTANCE_ID.test(id) || typeof name !== 'string' || !name.trim()) continue
      instanceNames[id] = name.trim().slice(0, 80)
    }
  }
  const instancePaths = {}
  if (settings.instancePaths && typeof settings.instancePaths === 'object') {
    for (const [id, path] of Object.entries(settings.instancePaths)) {
      if (!INSTANCE_ID.test(id) || !/^v[1-9][0-9]{0,2}$/.test(String(path))) continue
      instancePaths[id] = String(path)
    }
  }
  const instanceAliases = {}
  if (value.instanceAliases && typeof value.instanceAliases === 'object') {
    for (const [from, to] of Object.entries(value.instanceAliases)) {
      if (Object.keys(instanceAliases).length >= MAX_ALIASES) break
      if (!INSTANCE_ID.test(from) || !INSTANCE_ID.test(String(to)) || from === to) continue
      instanceAliases[from] = String(to)
    }
  }
  const heartbeat = Number(settings.heartbeatMs)
  return {
    ...base,
    ...rest,
    v: 1,
    machineId: typeof value.machineId === 'string' && value.machineId ? value.machineId : base.machineId,
    secret: typeof value.secret === 'string' && value.secret.length >= 20 ? value.secret : base.secret,
    label: typeof value.label === 'string' && value.label.trim() ? value.label : base.label,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : base.createdAt,
    secretRotatedAt: typeof value.secretRotatedAt === 'string' ? value.secretRotatedAt : null,
    defaultInstanceId: typeof value.defaultInstanceId === 'string' && INSTANCE_ID.test(value.defaultInstanceId)
      ? value.defaultInstanceId
      : null,
    instanceNames,
    instanceOrder: idList(value.instanceOrder),
    pinnedInstanceIds: [...new Set(idList(value.pinnedInstanceIds))],
    pinnedInitializedAt: typeof value.pinnedInitializedAt === 'string' ? value.pinnedInitializedAt : null,
    instanceAliases,
    settings: {
      heartbeatMs: Number.isInteger(heartbeat) && heartbeat >= 2000 ? heartbeat : base.settings.heartbeatMs,
      tailscaleBin: typeof settings.tailscaleBin === 'string' && settings.tailscaleBin.trim()
        ? settings.tailscaleBin.trim()
        : null,
      gateway: normalizeGateway(settings.gateway),
      routes: normalizeRoutes(settings.routes),
      instancePaths,
    },
  }
}

export { CONFIG_FILE, SERVE_FILE, HELPER_FILE, AUTOSTART_FILE, EVENTS_FILE }
