import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { StateStore } from '../src/state.js'

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-state-'))
  try {
    const store = new StateStore({ dir, home: tmpdir(), label: 'test-machine' })
    await store.init()
    await fn(store, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('creates a stable machine identity and secret', async () => {
  await withStore(async (store) => {
    const first = store.config
    assert.equal(first.label, 'test-machine')
    assert.match(first.machineId, /^[0-9a-f-]{36}$/)
    assert.ok(first.secret.length >= 40)
    const second = await store.reloadConfig()
    assert.equal(second.machineId, first.machineId)
    assert.equal(second.secret, first.secret)
  })
})

test('writes and reads instance records and events', async () => {
  await withStore(async (store) => {
    await store.saveInstance({ id: 'abc123', name: 'web · demo', dshPort: 3080, state: 'running' })
    const records = await store.listInstances()
    assert.equal(records.length, 1)
    assert.equal(records[0].name, 'web · demo')

    const event = await store.appendEvent({ type: 'session.completed', instanceId: 'abc123', sessionId: 's1', reason: 'completed' })
    assert.ok(event.id)
    const events = await store.readEventsSince(new Date(Date.now() - 1000).toISOString())
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'session.completed')
    const none = await store.readEventsSince(new Date(Date.now() + 1000).toISOString())
    assert.equal(none.length, 0)
  })
})

test('rotates the pairing secret', async () => {
  await withStore(async (store) => {
    const before = store.config.secret
    const after = await store.rotateSecret()
    assert.notEqual(after, before)
    assert.equal(store.config.secret, after)
    assert.ok(store.config.secretRotatedAt)
  })
})

test('normalizes missing and legacy config fields', async () => {
  await withStore(async (store) => {
    await store.updateConfig((config) => ({ ...config, ports: {}, settings: {} }))
    assert.equal(store.config.ports, undefined)
    assert.deepEqual(store.config.pinnedInstanceIds, [])
    assert.equal(store.config.pinnedInitializedAt, null)
    assert.deepEqual(store.config.instanceAliases, {})
    assert.equal(store.config.settings.heartbeatMs, 10000)
  })
})

test('serializes concurrent config mutations', async () => {
  await withStore(async (store) => {
    await Promise.all([
      store.mutateConfig((config) => ({ ...config, label: 'first' })),
      store.mutateConfig((config) => ({ ...config, instanceOrder: ['abc123'] })),
    ])
    assert.equal(store.config.label, 'first')
    assert.deepEqual(store.config.instanceOrder, ['abc123'])
  })
})
