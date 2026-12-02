/**
 * Tailscale Serve ownership and HTTPS port allocation.
 *
 * Each DSH instance and the helper get a root-path HTTPS port. Ports are
 * persisted per machine so a DSH restart reuses the same public URL; external
 * rules on a candidate port are never overwritten, and `tailscale serve reset`
 * is never used.
 */
import { normalizeManual } from './manual.js'
import { nowIso } from './util.js'

const HIGH_PORT_START = 20000
const HIGH_PORT_END = 20100

function preferredHelperPorts() {
  return [443, 8443, 10000]
}

function preferredInstancePorts() {
  return [8443, 10000, ...range(HIGH_PORT_START, HIGH_PORT_END)]
}

function findMappingPort(mappings, targetPort) {
  const match = mappings.find((mapping) => mapping.mount === '/' && mapping.targetPort === targetPort)
  return match ? match.port : null
}

function range(start, end) {
  const values = []
  for (let port = start; port <= end; port += 1) values.push(port)
  return values
}

export class ServeManager {
  constructor(options) {
    this.state = options.state
    this.env = options.env
    this.logger = options.logger ?? console
    this.last = null
  }

  /** Reconcile helper + instance mappings; returns an inspectable snapshot. */
  async reconcile({ helperPort, instances }) {
    return this.state.withServeLock(async () => {
      await this.state.reloadConfig()
      const config = this.state.config
      const manual = normalizeManual(config?.settings?.manual)
      if (manual.enabled) {
        const instancePorts = {}
        for (const instance of instances) {
          const port = manual.instanceHttpsPorts[instance.id]
          if (Number.isInteger(port)) instancePorts[instance.id] = port
        }
        config.ports = {
          ...config.ports,
          helperHttps: manual.helperHttpsPort,
          instances: { ...config.ports.instances, ...instancePorts },
        }
        await this.state.saveConfig()
        return {
          available: true,
          manual: true,
          helperHttpsPort: manual.helperHttpsPort,
          instancePorts,
          mappings: [],
          warnings: manual.host && manual.helperHttpsPort ? [] : ['manual-config-incomplete'],
          errors: [],
        }
      }
      const serveState = await this.state.loadServe()
      const status = await this.env.serveStatus()
      const mappings = status.mappings ?? []
      const occupied = new Set(mappings.map((mapping) => mapping.port))
      const owned = Array.isArray(serveState.owned) ? [...serveState.owned] : []
      const assigned = new Set()
      const warnings = []
      const errors = []

      const existingHelperPort = findMappingPort(mappings, helperPort)
      let helperHttpsPort = this.pickPort({
        kind: 'helper',
        saved: config.ports.helperHttps ?? existingHelperPort,
        preferred: config.settings.preferredHelperHttpsPorts?.length
          ? config.settings.preferredHelperHttpsPorts
          : preferredHelperPorts(),
        occupied,
        assigned,
      })
      if (status.ok && Number.isInteger(helperPort) && helperPort > 0) {
        const mapping = await this.ensureMapping({
          kind: 'helper',
          key: 'helper',
          httpsPort: helperHttpsPort,
          targetPort: helperPort,
          mappings,
          owned,
          warnings,
          assigned,
        })
        if (mapping.port) helperHttpsPort = mapping.port
        else if (mapping.errorKind) errors.push({ kind: mapping.errorKind, message: mapping.error ?? null })
      } else if (status.ok) {
        warnings.push('helper is not running; its permanent-link mapping is pending')
      }
      assigned.add(helperHttpsPort)
      occupied.add(helperHttpsPort)

      const instancePorts = {}
      for (const instance of instances) {
        const existingInstancePort = findMappingPort(mappings, instance.dshPort)
        let port = this.pickPort({
          kind: 'instance',
          saved: config.ports.instances?.[instance.id] ?? existingInstancePort,
          preferred: preferredInstancePorts(),
          occupied,
          assigned,
        })
        if (status.ok) {
          const mapping = await this.ensureMapping({
            kind: 'instance',
            key: instance.id,
            httpsPort: port,
            targetPort: instance.dshPort,
            mappings,
            owned,
            warnings,
            assigned,
          })
          if (mapping.port) port = mapping.port
          else if (mapping.errorKind) errors.push({ kind: mapping.errorKind, message: mapping.error ?? null })
        }
        instancePorts[instance.id] = port
        assigned.add(port)
        occupied.add(port)
      }

      config.ports = {
        ...config.ports,
        helperHttps: helperHttpsPort,
        instances: { ...config.ports.instances, ...instancePorts },
      }
      await this.state.saveConfig()
      if (status.ok) await this.state.saveServe({ v: 1, owned, updatedAt: nowIso() })

      const result = {
        available: status.ok,
        error: status.error,
        errorKind: status.errorKind,
        helperHttpsPort,
        instancePorts,
        mappings,
        owned,
        warnings,
        errors,
      }
      this.last = result
      return result
    })
  }

  pickPort({ kind, saved, preferred, occupied, assigned }) {
    if (Number.isInteger(saved) && saved > 0 && saved <= 65535 && !assigned.has(saved)) {
      if (!occupied.has(saved)) return saved
      // A saved port with an existing rule is only acceptable if that rule is
      // ours; the caller verifies the target. Keep it for now and let
      // ensureMapping decide whether to move.
      return saved
    }
    for (const port of preferred) {
      if (!occupied.has(port) && !assigned.has(port) && port !== 0) return port
    }
    for (let port = HIGH_PORT_START; port <= HIGH_PORT_END; port += 1) {
      if (!occupied.has(port) && !assigned.has(port)) return port
    }
    throw new Error(`no free HTTPS port available for ${kind}`)
  }

  async ensureMapping({ kind, key, httpsPort, targetPort, mappings, owned, warnings, assigned = new Set() }) {
    if (!Number.isInteger(targetPort) || targetPort <= 0) {
      return { port: null, error: 'invalid target port', errorKind: 'invalid-target' }
    }
    let port = httpsPort
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const existing = mappings.filter((mapping) => mapping.port === port)
      const root = existing.find((mapping) => mapping.mount === '/')
      const owner = owned.find((entry) => entry.kind === kind && entry.key === key && entry.httpsPort === port)
      // Only overwrite a rule whose target still matches what we recorded.
      const isOwned = Boolean(owner) && (!root || root.targetPort === owner.targetPort)
      if (root && root.targetPort === targetPort) {
        this.rememberOwned(owned, { kind, key, httpsPort: port, targetPort })
        return { port, adopted: true }
      }
      if (root && !isOwned) {
        warnings.push(`port ${port} is already used by another Tailscale Serve rule; moved ${kind}`)
        port = this.nextFreePort(mappings, owned, [port], assigned)
        continue
      }
      const added = await this.env.addServe(port, targetPort)
      if (added.ok) {
        this.rememberOwned(owned, { kind, key, httpsPort: port, targetPort })
        return { port, added: true }
      }
      if (added.errorKind === 'serve-port-in-use') {
        warnings.push(`port ${port} was rejected by Tailscale; trying the next port`)
        port = this.nextFreePort(mappings, owned, [port], assigned)
        continue
      }
      warnings.push(`Tailscale Serve failed for ${kind}: ${added.errorKind ?? 'unknown'}`)
      return { port: null, error: added.error, errorKind: added.errorKind }
    }
    return { port: null, error: 'no free port after retries', errorKind: 'serve-port-in-use' }
  }

  nextFreePort(mappings, owned, excluded, assigned = new Set()) {
    const occupied = new Set([...mappings.map((mapping) => mapping.port), ...excluded, ...assigned])
    for (const port of [8443, 10000, ...range(HIGH_PORT_START, HIGH_PORT_END)]) {
      if (!occupied.has(port)) return port
    }
    throw new Error('no free HTTPS port')
  }

  rememberOwned(owned, entry) {
    const index = owned.findIndex((item) => item.kind === entry.kind && item.key === entry.key)
    const next = { ...entry, updatedAt: nowIso() }
    if (index >= 0) owned[index] = next
    else owned.push(next)
  }

  /** Remove only rules this plugin recorded and whose target still matches. */
  async removeOwned() {
    return this.state.withServeLock(async () => {
      await this.state.reloadConfig()
      if (normalizeManual(this.state.config?.settings?.manual).enabled) {
        return { ok: true, manual: true, removed: [], skipped: [] }
      }
      const serveState = await this.state.loadServe()
      const status = await this.env.serveStatus()
      if (!status.ok) {
        return { ok: false, error: status.error, errorKind: status.errorKind, removed: [], skipped: [] }
      }
      const mappings = status.mappings ?? []
      const removed = []
      const skipped = []
      for (const entry of serveState.owned ?? []) {
        const current = mappings.find((mapping) => mapping.port === entry.httpsPort && mapping.mount === '/')
        if (!current) {
          skipped.push({ ...entry, reason: 'not-present' })
          continue
        }
        if (current.targetPort !== entry.targetPort) {
          skipped.push({ ...entry, reason: 'target-changed' })
          continue
        }
        const result = await this.env.removeServe(entry.httpsPort)
        if (result.ok) removed.push(entry)
        else skipped.push({ ...entry, reason: result.errorKind ?? 'remove-failed' })
      }
      await this.state.saveServe({ v: 1, owned: [], updatedAt: nowIso() })
      return { ok: true, removed, skipped }
    })
  }

  async snapshot({ helperPort, instances }) {
    await this.state.reloadConfig()
    const manual = normalizeManual(this.state.config?.settings?.manual)
    if (manual.enabled) {
      const describe = (kind, key, httpsPort, targetPort) => ({
        httpsPort,
        configured: Number.isInteger(httpsPort),
        targetPort,
        owned: true,
        manual: true,
        error: null,
      })
      return {
        available: true,
        manual: true,
        error: null,
        errorKind: null,
        helper: describe('helper', 'helper', manual.helperHttpsPort, helperPort),
        instances: Object.fromEntries(instances.map((instance) => [
          instance.id,
          describe('instance', instance.id, manual.instanceHttpsPorts[instance.id] ?? null, instance.dshPort),
        ])),
        mappings: [],
      }
    }
    const status = await this.env.serveStatus()
    const serveState = await this.state.loadServe()
    const mappings = status.mappings ?? []
    const owned = serveState.owned ?? []
    const describe = (kind, key, httpsPort) => {
      const mapping = mappings.find((item) => item.port === httpsPort && item.mount === '/')
      const owner = owned.find((item) => item.kind === kind && item.key === key)
      return {
        httpsPort,
        configured: Boolean(mapping),
        targetPort: mapping?.targetPort ?? null,
        owned: Boolean(owner),
        error: status.ok ? null : status.errorKind,
      }
    }
    return {
      available: status.ok,
      error: status.error,
      errorKind: status.errorKind,
      helper: describe('helper', 'helper', this.state.config?.ports?.helperHttps ?? null),
      instances: Object.fromEntries(instances.map((instance) => [
        instance.id,
        describe('instance', instance.id, this.state.config?.ports?.instances?.[instance.id] ?? null),
      ])),
      mappings,
    }
  }
}
