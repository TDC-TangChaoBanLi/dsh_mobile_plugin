import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { GatewayManager } from '../src/gateway.js'
import { createPasswordRecord, verifyPassword } from '../src/password.js'
import { assignInstancePaths, defaultGateway, normalizeGateway, normalizePublicOrigin } from '../src/routes.js'
import { StateStore } from '../src/state.js'

async function gatewayWithPassword(password = 'correct horse battery staple') {
  const auth = await createPasswordRecord(password)
  return normalizeGateway({
    ...defaultGateway(),
    auth: { user: 'dsh', ...auth },
  })
}

async function fixture({ password = 'correct horse battery staple', fetchStatus = 401 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'test' })
  await state.init()
  await state.updateConfig(async (config) => ({
    ...config,
    pinnedInstanceIds: ['aaa111', 'bbb222'],
    pinnedInitializedAt: new Date().toISOString(),
    settings: {
      ...config.settings,
      gateway: password ? await gatewayWithPassword(password) : normalizeGateway({ ...defaultGateway(), auth: { user: 'dsh' } }),
    },
  }))
  const added = []
  const funnels = []
  const removed = []
  const env = {
    refresh: async () => ({ tailscale: { dnsName: 'host.ts.net' } }),
    serveStatus: async () => ({ ok: true, mappings: [], error: null, errorKind: null }),
    addServe: async (port, target) => { added.push({ port, target }); return { ok: true } },
    addFunnel: async (port, target) => { funnels.push({ port, target }); return { ok: true } },
    removeServe: async (port) => { removed.push(port); return { ok: true } },
    removeFunnel: async (port) => { removed.push(port); return { ok: true } },
  }
  const supervisor = {
    ensured: 0,
    stopped: 0,
    restarted: 0,
    async ensure() { this.ensured += 1; return { running: true, port: 39770 } },
    async stop() { this.stopped += 1; return { running: false } },
    async restart() { this.restarted += 1; return { running: true } },
    async status() { return { running: true, port: 39770, version: 'test' } },
  }
  const fetch = async () => ({ status: fetchStatus })
  const manager = new GatewayManager({ state, env, supervisor, fetch })
  return { dir, state, env, supervisor, manager, added, funnels, removed }
}

test('assigns v1 and v2 stably', () => {
  const result = assignInstancePaths([
    { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z' },
    { id: 'bbb222', startedAt: '2026-01-02T00:00:00Z' },
  ], { aaa111: 'v1' })
  assert.deepEqual(result.paths, { aaa111: 'v1', bbb222: 'v2' })
})

test('normalizes only https origins without paths', () => {
  assert.equal(normalizePublicOrigin('https://dsh.example.com'), 'https://dsh.example.com')
  assert.equal(normalizePublicOrigin('https://dsh.example.com:8443'), 'https://dsh.example.com:8443')
  assert.equal(normalizePublicOrigin('http://dsh.example.com'), null)
  assert.equal(normalizePublicOrigin('https://dsh.example.com/dsh/v1'), null)
})

test('password records verify without storing plaintext', async () => {
  const record = await createPasswordRecord('a strong password')
  assert.equal(await verifyPassword(record, 'a strong password'), true)
  assert.equal(await verifyPassword(record, 'wrong'), false)
  assert.equal(JSON.stringify(record).includes('a strong password'), false)
})

test('reconciles one Tailscale gateway rule and writes targets', async () => {
  const ctx = await fixture()
  try {
    const plan = await ctx.manager.reconcile({
      instances: [
        { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z', dshPort: 3080 },
        { id: 'bbb222', startedAt: '2026-01-02T00:00:00Z', dshPort: 3081 },
      ],
    })
    assert.equal(plan.available, true)
    assert.deepEqual(plan.paths, { aaa111: 'v1', bbb222: 'v2' })
    assert.equal(plan.primaryOrigin, 'https://host.ts.net')
    assert.equal(plan.helperBase, 'https://host.ts.net/dsh/p')
    assert.equal(plan.instanceOrigins.aaa111, 'https://host.ts.net/dsh/v1')
    assert.equal(plan.instanceOrigins.bbb222, 'https://host.ts.net/dsh/v2')
    assert.deepEqual(ctx.added, [{ port: 443, target: 39770 }])
    assert.equal(ctx.supervisor.ensured, 1)
    const gatewayConfig = JSON.parse(await readFile(join(ctx.dir, 'gateway.json'), 'utf8'))
    assert.equal(gatewayConfig.listen, '127.0.0.1:39770')
    assert.deepEqual(gatewayConfig.targets.instances, { v1: 3080, v2: 3081 })
    assert.equal(gatewayConfig.v, 3)
    assert.equal(gatewayConfig.targets.helper, undefined)
    assert.deepEqual(gatewayConfig.hosts, ['host.ts.net'])
    assert.equal(gatewayConfig.security.enabled, true)
    assert.equal(gatewayConfig.security.maxFailedAttempts, 3)
    assert.ok(gatewayConfig.machineId)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('does not write Tailscale rules when auth is missing or bypassed', async () => {
  const ctx = await fixture({ password: null })
  try {
    const plan = await ctx.manager.reconcile({
      instances: [{ id: 'aaa111', startedAt: '2026-01-01T00:00:00Z', dshPort: 3080 }],
    })
    assert.equal(plan.available, false)
    assert.equal(ctx.added.length, 0)
    assert.ok(plan.errors.some((error) => error.kind === 'gateway-auth-missing'))
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('keeps a classified gateway startup failure in the plan', async () => {
  const ctx = await fixture()
  try {
    ctx.supervisor.ensure = async () => {
      const error = new Error('内置网关无法监听 127.0.0.1:39770：端口已被占用或被系统保留。')
      error.gatewayKind = 'gateway-port-in-use'
      throw error
    }
    const plan = await ctx.manager.reconcile({
      instances: [{ id: 'aaa111', startedAt: '2026-01-01T00:00:00Z', dshPort: 3080 }],
    })
    const failure = plan.errors.find((error) => error.kind === 'gateway-port-in-use')
    assert.ok(failure)
    assert.match(failure.message, /39770/)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('funnel route uses the funnel command and the same gateway port', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.updateConfig((config) => ({
      ...config,
      settings: {
        ...config.settings,
        routes: config.settings.routes.map((route) => (
          route.id === 'tailscale-funnel' ? { ...route, enabled: true } : { ...route, enabled: false }
        )),
      },
    }))
    const plan = await ctx.manager.reconcile({
      instances: [{ id: 'aaa111', startedAt: '2026-01-01T00:00:00Z', dshPort: 3080 }],
    })
    assert.equal(plan.available, true)
    assert.deepEqual(ctx.funnels, [{ port: 8443, target: 39770 }])
    assert.equal(plan.primaryOrigin, 'https://host.ts.net:8443')
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('setGateway hashes the password and restarts on listen change', async () => {
  const ctx = await fixture()
  try {
    const result = await ctx.manager.setGateway({
      listen: '127.0.0.1:39771',
      user: 'owner',
      password: 'another strong password',
    })
    assert.equal(result.listen, '127.0.0.1:39771')
    assert.equal(ctx.supervisor.restarted, 1)
    const saved = ctx.state.config.settings.gateway
    assert.equal(saved.auth.user, 'owner')
    assert.equal(saved.auth.hash.length > 20, true)
    assert.equal(JSON.stringify(saved).includes('another strong password'), false)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('removes legacy helper and per-instance Tailscale mappings', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.saveServe({
      v: 1,
      owned: [
        { kind: 'helper', key: 'helper', httpsPort: 20000, targetPort: 39765 },
        { kind: 'instance', key: 'aaa111', httpsPort: 10000, targetPort: 3080 },
        { kind: 'instance', key: 'bbb222', httpsPort: 20001, targetPort: 3081 },
      ],
    })
    ctx.env.serveStatus = async () => ({
      ok: true,
      error: null,
      errorKind: null,
      mappings: [
        { port: 20000, mount: '/', targetPort: 39765, funnel: false },
        { port: 10000, mount: '/', targetPort: 3080, funnel: false },
        { port: 20001, mount: '/', targetPort: 3081, funnel: false },
      ],
    })
    await ctx.manager.reconcile({
      instances: [
        { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z', dshPort: 3080 },
        { id: 'bbb222', startedAt: '2026-01-02T00:00:00Z', dshPort: 3081 },
      ],
    })
    assert.deepEqual(ctx.removed.sort(), [10000, 20000, 20001])
    const serve = await ctx.state.loadServe()
    assert.equal(serve.owned.some((entry) => entry.kind === 'helper' || entry.kind === 'instance'), false)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})
