import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PluginApi } from '../src/api.js'
import { StateStore } from '../src/state.js'

const ID = 'abc123def456'
const ALIAS = 'a1b2c3d4e5f6'

async function fixture(record = { state: 'running' }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-api-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'api-test' })
  await state.init()
  await state.saveInstance({
    id: ID, key: 'web:3090', name: 'web · demo', dshPort: 3090, ...record,
  })
  const calls = { reconcile: 0, write: 0 }
  const api = new PluginApi({
    ctx: {
      webServer: {
        port: 3090,
        register() { return () => {} },
      },
      connection: {
        authenticatedUrl(base) { return `${base.replace(/\/$/, '')}/?token=t` },
        requestRejection() { return undefined },
      },
      get() { return undefined },
    },
    state,
    env: { refresh: async () => ({}), setTailscaleBin() {} },
    serve: {
      supervisor: { gatewayPath: '/tmp/gateway.mjs' },
      last: null,
      snapshot: async () => ({
        gateway: { enabled: true, authConfigured: true, listen: '127.0.0.1:39770', running: true, ok: true, errorKind: null, error: null, supervisor: { pid: 1, version: '0.4.0', startedAt: null } },
        routes: [],
        instancePaths: {},
        primaryRouteId: null,
      }),
    },
    autostart: { status: async () => ({ supported: false, note: 'unsupported', gateway: null, instances: {} }) },
    instance: {
      id: ID,
      profile: 'web',
      cwd: '/tmp',
      write: async () => { calls.write += 1 },
      stop: async () => {},
    },
    events: {},
    reconcile: async () => { calls.reconcile += 1 },
    reap: async () => [],
    discover: async () => [],
    logger: { warn() {}, error() {} },
  })
  return { dir, state, api, calls, close: async () => rm(dir, { recursive: true, force: true }) }
}

test('pins, unpins, and resolves aliases', async () => {
  const ctx = await fixture({ state: 'stopped' })
  try {
    let result = await ctx.api.runAction('set-instance-pinned', { instanceId: ID, pinned: true })
    assert.equal(result.pinned, true)
    assert.deepEqual(ctx.state.config.pinnedInstanceIds, [ID])
    assert.ok(ctx.state.config.pinnedInitializedAt)

    result = await ctx.api.runAction('set-instance-pinned', { instanceId: ID, pinned: false })
    assert.equal(result.pinned, false)
    assert.deepEqual(ctx.state.config.pinnedInstanceIds, [])
    assert.equal(await ctx.state.getInstance(ID), null)

    // A deleted record cannot be pinned again; the alias needs a live record.
    await ctx.state.saveInstance({ id: ID, state: 'running', dshPort: 3090 })
    await ctx.state.mutateConfig((config) => ({
      ...config,
      instanceAliases: { [ALIAS]: ID },
    }))
    result = await ctx.api.runAction('set-instance-pinned', { instanceId: ALIAS, pinned: true })
    assert.equal(result.id, ID)
    assert.deepEqual(ctx.state.config.pinnedInstanceIds, [ID])
    assert.ok(ctx.calls.reconcile >= 3)
    assert.ok(ctx.calls.write >= 2)
  } finally {
    await ctx.close()
  }
})

test('setting a default pins the instance; unpinning clears the default', async () => {
  const ctx = await fixture({ state: 'running' })
  try {
    await ctx.api.runAction('set-default-instance', { instanceId: ID })
    assert.equal(ctx.state.config.defaultInstanceId, ID)
    assert.deepEqual(ctx.state.config.pinnedInstanceIds, [ID])

    await ctx.api.runAction('set-instance-pinned', { instanceId: ID, pinned: false })
    assert.equal(ctx.state.config.defaultInstanceId, null)
  } finally {
    await ctx.close()
  }
})
