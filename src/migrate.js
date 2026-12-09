/**
 * One-time upgrade migration.
 *
 * Older releases identified an instance by `profile + launch cwd`, so a DSH
 * server restarted from another directory left a new record behind for the same
 * endpoint. This module collapses those records onto a stable `(profile, port)`
 * key, keeps the existing id/pin/name where possible, removes the standalone
 * helper process, and bootstraps the first pin.
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { computeInstanceId, computeInstanceKey, recordKey } from './instances.js'
import {
  isProcessAlive,
  isRecordLive,
  isHelperProcess,
  stopProcess,
} from './liveness.js'
import { nowIso } from './util.js'

const MAX_ALIASES = 64

/**
 * @param options.state StateStore instance.
 * @param options.profile current DSH profile.
 * @param options.port current DSH web port.
 * @param options.pid current DSH PID.
 * @returns `{ currentId, pinnedIds, aliases, removed, changed }`.
 */
export async function migrateLegacyState({ state, profile, port, pid = process.pid, logger = console }) {
  const currentKey = computeInstanceKey({ profile, port })
  const freshId = computeInstanceId({ profile, port })
  return state.withMigrationLock(async () => {
    await stopLegacyHelper(state, logger)
    const config = await state.reloadConfig()
    const records = await state.listInstances()
    const pinned = new Set(config.pinnedInstanceIds ?? [])
    const heartbeatMs = config.settings?.heartbeatMs ?? 10000

    const groups = new Map()
    const ungrouped = []
    for (const record of records) {
      const key = recordKey(record)
      if (!key) {
        ungrouped.push(record)
        continue
      }
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(record)
    }

    const aliases = {}
    const removed = []
    const surviving = new Set()
    const canonicalByKey = new Map()
    const writes = []
    const deletes = new Set()

    for (const [key, group] of groups) {
      const current = key === currentKey
      const canonical = pickCanonical(group, { current, pinned, pid })
      const canonicalId = canonical?.id ?? freshId
      canonicalByKey.set(key, canonicalId)
      const groupPinned = group.some((record) => pinned.has(record.id)) || pinned.has(canonicalId)
      const live = canonical ? isRecordLive(canonical, { heartbeatMs }) : current
      // A dead, unpinned group can disappear immediately. Keep the current
      // endpoint: the reporter is about to write a fresh record for it.
      if (!current && !groupPinned && !live) {
        for (const record of group) {
          deletes.add(record.id)
          removed.push(record.id)
        }
        continue
      }
      surviving.add(canonicalId)
      if (canonical) {
        const next = {
          ...canonical,
          id: canonicalId,
          key,
        }
        // Do not make a dead pinned record look alive again: mark it stopped.
        if (!current && !live) next.state = 'stopped'
        writes.push(next)
      }
      for (const record of group) {
        if (record.id === canonicalId) continue
        deletes.add(record.id)
        aliases[record.id] = canonicalId
        removed.push(record.id)
      }
    }

    for (const record of ungrouped) {
      if (pinned.has(record.id) || isRecordLive(record, { heartbeatMs })) {
        surviving.add(record.id)
        continue
      }
      deletes.add(record.id)
      removed.push(record.id)
    }

    const currentId = canonicalByKey.get(currentKey) ?? freshId
    surviving.add(currentId)

    for (const id of deletes) {
      await state.removeInstance(id).catch(() => {})
    }
    for (const record of writes) {
      // The current process will write its own fresh record in reporter.start().
      if (record.id === currentId) continue
      await state.saveInstance(record).catch((error) => {
        logger.warn?.(`[dsh-mobile] migration could not rewrite instance ${record.id}: ${String(error)}`)
      })
    }

    const nextConfig = await state.mutateConfig((draft) => {
      const remap = (id) => {
        let value = id
        const seen = new Set()
        while (aliases[value] && !seen.has(value)) {
          seen.add(value)
          value = aliases[value]
        }
        return value
      }

      const names = {}
      for (const [id, name] of Object.entries(draft.instanceNames ?? {})) {
        const target = remap(id)
        if (!surviving.has(target)) continue
        if (!names[target] || id === target) names[target] = name
      }

      const paths = {}
      for (const [id, path] of Object.entries(draft.settings?.instancePaths ?? {})) {
        const target = remap(id)
        if (!surviving.has(target)) continue
        if (!paths[target] || id === target) paths[target] = path
      }

      const order = []
      for (const id of draft.instanceOrder ?? []) {
        const target = remap(id)
        if (surviving.has(target) && !order.includes(target)) order.push(target)
      }

      const nextPins = []
      for (const id of draft.pinnedInstanceIds ?? []) {
        const target = remap(id)
        if (!surviving.has(target) || nextPins.includes(target)) continue
        nextPins.push(target)
      }

      const defaultId = draft.defaultInstanceId ? remap(draft.defaultInstanceId) : null
      const nextDefault = defaultId && surviving.has(defaultId) ? defaultId : null

      const nextAliases = {}
      for (const [from, to] of Object.entries(draft.instanceAliases ?? {})) {
        if (Object.keys(nextAliases).length >= MAX_ALIASES) break
        const target = remap(to)
        if (!surviving.has(target) || from === target) continue
        nextAliases[from] = target
      }
      for (const [from, target] of Object.entries(aliases)) {
        if (Object.keys(nextAliases).length >= MAX_ALIASES) break
        const resolved = remap(target)
        if (!surviving.has(resolved) || from === resolved) continue
        nextAliases[from] = resolved
      }

      let pinnedInitializedAt = draft.pinnedInitializedAt ?? null
      if (!pinnedInitializedAt) {
        if (nextPins.length === 0) {
          const choice = bootstrapPin({
            currentId,
            currentExists: groups.has(currentKey),
            groups,
            canonicalByKey,
            heartbeatMs,
          })
          if (choice && !nextPins.includes(choice)) nextPins.unshift(choice)
        }
        pinnedInitializedAt = nowIso()
      }

      return {
        ...draft,
        instanceNames: names,
        instanceOrder: order,
        defaultInstanceId: nextDefault,
        pinnedInstanceIds: nextPins,
        pinnedInitializedAt,
        instanceAliases: nextAliases,
        settings: {
          ...draft.settings,
          instancePaths: paths,
        },
      }
    })

    return {
      currentId,
      currentKey,
      pinnedIds: nextConfig.pinnedInstanceIds,
      aliases: nextConfig.instanceAliases,
      removed,
      changed: deletes.size > 0 || writes.length > 0 || nextConfig.pinnedInitializedAt !== config.pinnedInitializedAt,
    }
  })
}

function pickCanonical(group, { current, pinned, pid }) {
  if (!group.length) return null
  const pinnedRecords = group.filter((record) => pinned.has(record.id))
  if (pinnedRecords.length) return mostRecent(pinnedRecords)
  const currentPid = group.find((record) => record.pid === pid)
  if (currentPid) return currentPid
  const live = group.filter((record) => isRecordLive(record))
  if (live.length) return mostRecent(live)
  // For the current endpoint, the newest failed/old run is the best id to
  // adopt; for other endpoints the newest record is also the least surprising.
  return mostRecent(group) ?? (current ? group[0] : group[0])
}

function mostRecent(records) {
  return [...records].sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))[0] ?? null
}

function bootstrapPin({ currentId, currentExists, groups, canonicalByKey, heartbeatMs }) {
  if (currentExists) return currentId
  const liveIds = []
  for (const [key, group] of groups) {
    if (key === undefined) continue
    const id = canonicalByKey.get(key)
    if (!id) continue
    if (group.some((record) => isRecordLive(record, { heartbeatMs }))) liveIds.push({ id, startedAt: group[0]?.startedAt ?? '' })
  }
  liveIds.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
  return liveIds[0]?.id ?? currentId
}

async function stopLegacyHelper(state, logger) {
  const saved = await state.loadHelperState().catch(() => null)
  if (saved?.pid) {
    if (isProcessAlive(saved.pid) && isHelperProcess(saved.pid)) {
      await stopProcess(saved.pid, isHelperProcess).catch((error) => {
        logger.warn?.(`[dsh-mobile] could not stop legacy helper ${saved.pid}: ${String(error)}`)
      })
    } else if (isProcessAlive(saved.pid)) {
      logger.warn?.(`[dsh-mobile] helper.json points at PID ${saved.pid}, which is not the legacy helper; leaving it alone`)
    }
  }
  await state.clearHelperState().catch(() => {})
  await fs.rm(join(state.locksDir, 'helper.lock'), { force: true }).catch(() => {})
}
