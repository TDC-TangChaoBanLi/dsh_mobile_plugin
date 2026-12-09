/**
 * Unpinned instances are ephemeral: once their owner process stops they are
 * deleted from the state directory and from the gateway. Pinned instances stay
 * as explicit offline entries until the user unpins them.
 *
 * The gateway process runs this on a timer so cleanup also happens when DSH
 * crashes instead of shutting down gracefully. The host also runs it during
 * reconcile, which additionally prunes config references.
 */
import { isProcessAlive, isRecordLive } from './liveness.js'

/**
 * Delete records that no longer belong to a running DSH and are not pinned.
 *
 * @param options.state StateStore.
 * @param options.currentPid current DSH pid; its record is never reaped here.
 * @param options.heartbeatMs configured heartbeat interval.
 * @param options.now current timestamp for tests.
 * @returns removed records.
 */
export async function reapInstances({
  state,
  currentPid = null,
  heartbeatMs = state.config?.settings?.heartbeatMs ?? 10000,
  now = Date.now(),
  logger = console,
} = {}) {
  const config = await state.reloadConfig().catch(() => state.config)
  const pinned = new Set(config?.pinnedInstanceIds ?? [])
  const records = await state.listInstances().catch(() => [])
  const removed = []
  for (const record of records) {
    if (currentPid !== null && record.pid === currentPid) continue
    const live = isRecordLive(record, { now, heartbeatMs })
    const stopped = record.state === 'stopped'
    if (live) continue
    if (pinned.has(record.id)) {
      if (record.state !== 'stopped') {
        await state.saveInstance({ ...record, state: 'stopped' }).catch(() => {})
      }
      continue
    }
    await state.removeInstance(record.id).catch((error) => {
      logger.warn?.(`[dsh-mobile] could not remove stale instance ${record.id}: ${String(error)}`)
    })
    removed.push(record)
    await state.appendEvent({
      type: 'instance.removed',
      instanceId: record.id,
      instanceName: record.name ?? record.id,
      reason: stopped ? 'stopped' : 'stale',
    }).catch(() => {})
  }
  return removed
}

/**
 * Remove config references to records that no longer exist. This is a no-op
 * when there is nothing to prune.
 *
 * @param options.state StateStore.
 * @param options.records current records (the caller already listed them).
 * @param options.keepIds ids that must survive even if not written yet.
 * @returns whether config changed.
 */
export async function pruneConfig({ state, records, keepIds = [] } = {}) {
  const alive = new Set(records.map((record) => record.id))
  for (const id of keepIds) alive.add(id)
  let changed = false
  const resolved = await state.mutateConfig((config) => {
    const pins = (config.pinnedInstanceIds ?? []).filter((id) => alive.has(id))
    const names = Object.fromEntries(Object.entries(config.instanceNames ?? {}).filter(([id]) => alive.has(id)))
    const paths = Object.fromEntries(Object.entries(config.settings?.instancePaths ?? {}).filter(([id]) => alive.has(id)))
    const order = (config.instanceOrder ?? []).filter((id) => alive.has(id))
    const aliases = Object.fromEntries(Object.entries(config.instanceAliases ?? {}).filter(([, target]) => alive.has(target)))
    const defaultId = config.defaultInstanceId && alive.has(config.defaultInstanceId) ? config.defaultInstanceId : null
    const next = {
      ...config,
      pinnedInstanceIds: pins,
      instanceNames: names,
      instanceOrder: order,
      instanceAliases: aliases,
      defaultInstanceId: defaultId,
      settings: { ...config.settings, instancePaths: paths },
    }
    changed = JSON.stringify(next) !== JSON.stringify(config)
    return next
  })
  return { changed, config: resolved }
}
