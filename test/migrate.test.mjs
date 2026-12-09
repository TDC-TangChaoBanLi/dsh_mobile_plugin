import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { migrateLegacyState } from '../src/migrate.js'
import { StateStore } from '../src/state.js'

const START = {
  d166: '2026-12-09T10:00:13.924Z',
  a051: '2026-12-09T07:45:41.978Z',
  a00a: '2026-12-09T07:57:08.773Z',
  a065: '2026-12-09T06:01:01.426Z',
}
const IDS = {
  d166: 'd166a66ba5d8',
  a051: '51bfb4247e58',
  a00a: '0a3b3d241d2c',
  a065: '65caa0fb3877',
}

async function withState(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-migrate-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'migrate-test' })
  await state.init()
  try {
    await fn(state, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function seedRuntimeState(state) {
  await state.updateConfig((config) => ({
    ...config,
    settings: {
      ...config.settings,
      instancePaths: {
        [IDS.a065]: 'v1',
        [IDS.a00a]: 'v2',
        [IDS.d166]: 'v3',
        [IDS.a051]: 'v4',
      },
    },
  }))
  const records = [
    { id: IDS.d166, profile: 'web', cwd: '/home/fiveages/fa-py-libraries', pid: 901273, dshPort: 3090, startedAt: START.d166, state: 'running' },
    { id: IDS.a051, profile: 'web', cwd: '/home/fiveages/ubuntu24', pid: 532518, dshPort: 3090, startedAt: START.a051, state: 'running' },
    { id: IDS.a00a, profile: 'web', cwd: '/home/fiveages/ros2_ws', pid: 635931, dshPort: 3090, startedAt: START.a00a, state: 'running' },
    { id: IDS.a065, profile: 'web', cwd: '/run/host/home/fiveages', pid: 332054, dshPort: 3080, startedAt: START.a065, state: 'running' },
  ]
  for (const record of records) await state.saveInstance(record)
}

test('collapses three records for the same endpoint and pins the current one', async () => {
  await withState(async (state) => {
    await seedRuntimeState(state)
    const result = await migrateLegacyState({
      state, profile: 'web', port: 3090, pid: 123456, logger: { warn() {} },
    })
    assert.equal(result.currentId, IDS.d166)
    assert.equal(result.aliases[IDS.a051], IDS.d166)
    assert.equal(result.aliases[IDS.a00a], IDS.d166)
    assert.equal(result.aliases[IDS.a065], undefined)
    assert.deepEqual(result.pinnedIds, [IDS.d166])
    assert.deepEqual(result.removed.sort(), [IDS.a051, IDS.a00a, IDS.a065].sort())

    const records = await state.listInstances()
    assert.equal(records.length, 1)
    assert.equal(records[0].id, IDS.d166)
    assert.equal(state.config.pinnedInstanceIds.includes(IDS.d166), true)
    assert.ok(state.config.pinnedInitializedAt)
    assert.deepEqual(state.config.settings.instancePaths, { [IDS.d166]: 'v3' })
  })
})

test('keeps a pinned offline record with the new stable key', async () => {
  await withState(async (state) => {
    await seedRuntimeState(state)
    await state.updateConfig((config) => ({
      ...config,
      pinnedInstanceIds: [IDS.a065],
      pinnedInitializedAt: new Date().toISOString(),
    }))
    const result = await migrateLegacyState({
      state, profile: 'web', port: 3090, pid: 123456, logger: { warn() {} },
    })
    assert.equal(result.currentId, IDS.d166)
    const records = await state.listInstances()
    assert.equal(records.length, 2)
    const offline = records.find((record) => record.id === IDS.a065)
    assert.equal(offline.state, 'stopped')
    assert.equal(offline.key, 'web:3080')
    assert.deepEqual(state.config.pinnedInstanceIds, [IDS.a065])
  })
})

test('does not re-pin after the user unpinned every instance', async () => {
  await withState(async (state) => {
    await seedRuntimeState(state)
    const result = await migrateLegacyState({
      state, profile: 'web', port: 3090, pid: 123456, logger: { warn() {} },
    })
    assert.equal(result.currentId, IDS.d166)
    await state.mutateConfig((config) => ({ ...config, pinnedInstanceIds: [] }))
    const second = await migrateLegacyState({
      state, profile: 'web', port: 3090, pid: 123456, logger: { warn() {} },
    })
    assert.deepEqual(second.pinnedIds, [])
  })
})
