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
  const calls = { reconcile: 0, write: 0, gateway: null }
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
      setGateway: async (value) => {
        calls.gateway = value
        return { ok: true, configuredAt: '2026-12-09T00:00:00.000Z', listen: value.listen ?? '127.0.0.1:39770' }
      },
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


test('limits password and cleanup changes to the local administrator', async () => {
  const ctx = await fixture()
  try {
    await assert.rejects(
      () => ctx.api.runAction('save-gateway', { password: 'a very strong password' }, { localAdmin: false }),
      (error) => error.code === 'local-admin-only' && error.statusCode === 403,
    )
    assert.equal(ctx.calls.gateway, null)
    await assert.rejects(
      () => ctx.api.runAction('cleanup', { confirm: true }, { localAdmin: false }),
      (error) => error.code === 'local-admin-only',
    )

    const result = await ctx.api.runAction(
      'save-gateway',
      { user: 'dsh', listen: '127.0.0.1:39770', password: 'a very strong password' },
      { localAdmin: true },
    )
    assert.equal(result.ok, true)
    assert.equal(ctx.calls.gateway.password, 'a very strong password')
    const events = await ctx.state.readEventsSince(null, 20)
    assert.ok(events.some((event) => event.type === 'security.password_changed'))
  } finally {
    await ctx.close()
  }
})

test('rotates the permanent entry and records a security event', async () => {
  const ctx = await fixture()
  try {
    const before = ctx.state.config.secret
    const result = await ctx.api.runAction('regenerate-secret', {}, { localAdmin: false })
    assert.ok(result.rotatedAt)
    assert.notEqual(ctx.state.config.secret, before)
    assert.ok(ctx.calls.write >= 1)
    const events = await ctx.state.readEventsSince(null, 20)
    assert.ok(events.some((event) => event.type === 'security.secret_rotated'))
  } finally {
    await ctx.close()
  }
})

test('reports adminAllowed and security alerts in state', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.appendEvent({
      type: 'security.auth_attack',
      reason: 'lockout',
      detail: JSON.stringify({ until: '2026-12-09T00:01:00.000Z' }),
    })
    const remote = await ctx.api.buildState({ req: {
      headers: { host: 'dsh.example.com' },
      socket: { remoteAddress: '127.0.0.1' },
    } })
    assert.equal(remote.gateway.adminAllowed, false)
    assert.ok(remote.securityAlerts.some((event) => event.type === 'security.auth_attack'))

    const local = await ctx.api.buildState({ req: {
      headers: { host: '127.0.0.1:3090' },
      socket: { remoteAddress: '127.0.0.1' },
    } })
    assert.equal(local.gateway.adminAllowed, true)
  } finally {
    await ctx.close()
  }
})

test('示例状态包含链接生成失败原因，顶部不再显示全部就绪', async () => {
  const error = '当前 DSH 没有提供带登录令牌的入口地址，请确认默认的 Token 登录组件已启用'
  const ctx = await fixture({ state: 'running', accessError: error, accessUrl: null })
  try {
    await ctx.state.mutateConfig((config) => ({ ...config, pinnedInstanceIds: [ID] }))
    const state = await ctx.api.buildState()
    assert.equal(state.setup.required, true)
    assert.ok(state.setup.reasons.includes('access-link-error'))
    assert.match(state.setup.details['access-link-error'], /web · demo/)
    assert.match(state.setup.details['access-link-error'], /Token 登录组件/)
    const instance = state.instances.find((item) => item.id === ID)
    assert.equal(instance.serve.configured, false)
    assert.equal(instance.serve.error, error)
  } finally {
    await ctx.close()
  }
})
