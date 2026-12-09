import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pruneConfig, reapInstances } from '../src/reaper.js'
import { StateStore } from '../src/state.js'

async function withState(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-reaper-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'reaper-test' })
  await state.init()
  try {
    await fn(state)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function saveOld(state, record, ageMs = 120000) {
  await state.saveInstance(record)
  const path = join(state.instancesDir, `${record.id}.json`)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  saved.updatedAt = new Date(Date.now() - ageMs).toISOString()
  await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`)
}

test('removes stopped or dead unpinned records and keeps pinned ones', async () => {
  await withState(async (state) => {
    const now = new Date().toISOString()
    await state.saveInstance({ id: 'aaa111', name: 'live', state: 'running', updatedAt: now, dshPort: 3090 })
    await state.saveInstance({ id: 'bbb222', name: 'stopped', state: 'stopped', updatedAt: now, dshPort: 3090 })
    await saveOld(state, { id: 'ccc333', name: 'stale', state: 'running', dshPort: 3090 })
    await state.saveInstance({ id: 'ddd444', name: 'pinned stopped', state: 'stopped', updatedAt: now, dshPort: 3090 })
    await saveOld(state, { id: 'eee555', name: 'pinned stale', state: 'running', dshPort: 3090 })
    await state.mutateConfig((config) => ({
      ...config,
      pinnedInstanceIds: ['ddd444', 'eee555'],
      pinnedInitializedAt: now,
    }))

    const removed = await reapInstances({ state, heartbeatMs: 10000, logger: { warn() {} } })
    assert.deepEqual(removed.map((record) => record.id).sort(), ['bbb222', 'ccc333'])
    const records = await state.listInstances()
    assert.deepEqual(records.map((record) => record.id).sort(), ['aaa111', 'ddd444', 'eee555'])
    assert.equal(records.find((record) => record.id === 'eee555').state, 'stopped')
    const events = await state.readEventsSince(new Date(Date.now() - 60000).toISOString())
    assert.equal(events.filter((event) => event.type === 'instance.removed').length, 2)
  })
})

test('never reaps the current process record', async () => {
  await withState(async (state) => {
    await saveOld(state, { id: 'aaa111', state: 'running', pid: process.pid, dshPort: 3090 })
    const removed = await reapInstances({ state, currentPid: process.pid, logger: { warn() {} } })
    assert.deepEqual(removed, [])
    assert.equal((await state.listInstances()).length, 1)
  })
})

test('prunes config references to records that no longer exist', async () => {
  await withState(async (state) => {
    await state.saveInstance({ id: 'aaa111', name: 'live', state: 'running', updatedAt: new Date().toISOString(), dshPort: 3090 })
    await state.mutateConfig((config) => ({
      ...config,
      pinnedInstanceIds: ['aaa111', 'bad111'],
      instanceNames: { aaa111: 'live', bad111: 'gone' },
      instanceOrder: ['bad111', 'aaa111'],
      defaultInstanceId: 'bad111',
      instanceAliases: { ace111: 'bad111', b0b111: 'aaa111' },
      settings: {
        ...config.settings,
        instancePaths: { aaa111: 'v1', bad111: 'v2' },
      },
    }))
    const result = await pruneConfig({ state, records: await state.listInstances(), keepIds: ['aaa111'] })
    assert.equal(result.changed, true)
    assert.deepEqual(state.config.pinnedInstanceIds, ['aaa111'])
    assert.deepEqual(state.config.instanceNames, { aaa111: 'live' })
    assert.deepEqual(state.config.instanceOrder, ['aaa111'])
    assert.equal(state.config.defaultInstanceId, null)
    assert.deepEqual(state.config.instanceAliases, { b0b111: 'aaa111' })
    assert.deepEqual(state.config.settings.instancePaths, { aaa111: 'v1' })
  })
})
