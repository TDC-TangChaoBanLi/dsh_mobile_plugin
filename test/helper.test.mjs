import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHelperApp } from '../src/helper-app.js'
import { StateStore } from '../src/state.js'

async function startHelper(stateDir) {
  const app = createHelperApp({ stateDir, logger: { warn() {} } })
  const server = createHttpServer((req, res) => {
    app.handle(req, res).catch((error) => {
      res.writeHead(500)
      res.end(String(error?.stack ?? error))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    app,
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      await app.close()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-helper-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'helper-test' })
  await state.init()
  const probe = createNetServer((socket) => socket.end())
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const dshPort = probe.address().port
  const pinnedId = 'abc123def456'
  const unpinnedId = 'fff123def456'
  const route = {
    origin: 'https://host.tailnet.ts.net:8443',
    accessUrl: 'https://host.tailnet.ts.net:8443/dsh/v1/?token=secret-token',
    permanentUrl: null,
    error: null,
  }
  await state.saveInstance({
    id: pinnedId,
    key: 'web:8443',
    name: 'web · demo',
    dshPort,
    state: 'running',
    accessUrl: route.accessUrl,
    routes: { tailscale: route },
    primaryRouteId: 'tailscale',
    sessions: { activeSessions: 1, liveSessions: 2, lastActivityAt: new Date().toISOString() },
    tailnetHost: 'host.tailnet.ts.net',
  })
  await state.saveInstance({
    id: unpinnedId,
    key: 'web:9443',
    name: 'web · hidden',
    dshPort,
    state: 'running',
    accessUrl: 'https://host.tailnet.ts.net:9443/dsh/v1/?token=hidden',
  })
  await state.mutateConfig((config) => ({
    ...config,
    pinnedInstanceIds: [pinnedId],
    pinnedInitializedAt: new Date().toISOString(),
    instancePaths: { [pinnedId]: 'v1', [unpinnedId]: 'v2' },
    settings: {
      ...config.settings,
      routes: [{
        id: 'tailscale', kind: 'tailscale', provider: 'tailscale-serve', label: 'Tailscale',
        enabled: true, httpsPort: 56670, publicOrigin: null,
      }],
      primaryRouteId: 'tailscale',
    },
  }))
  const helper = await startHelper(dir)
  return {
    dir,
    state,
    helper,
    dshPort,
    pinnedId,
    unpinnedId,
    close: async () => {
      await helper.close()
      await new Promise((resolve) => probe.close(resolve))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('exposes health, pinned status, auth, redirects and events', async () => {
  const ctx = await setup()
  const base = ctx.helper.base
  try {
    const health = await fetch(`${base}/healthz`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    const denied = await fetch(`${base}/v1/status`)
    assert.equal(denied.status, 401)

    const statusResponse = await fetch(`${base}/v1/status`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
    })
    assert.equal(statusResponse.status, 200)
    const status = await statusResponse.json()
    assert.equal(status.v, 1)
    assert.equal(status.machine.id, ctx.state.config.machineId)
    assert.equal(status.instances.length, 1)
    assert.equal(status.instances[0].id, ctx.pinnedId)
    assert.equal(status.instances[0].pinned, true)
    assert.equal(status.instances[0].online, true)
    assert.equal(status.instances[0].activeSessions, 1)
    assert.match(status.instances[0].permanentUrl, /\/dsh\/p\/[A-Za-z0-9_-]+\/i\/abc123def456$/)
    assert.equal(status.counts.instances, 1)

    const redirect = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/`, { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), 'https://host.tailnet.ts.net:8443/dsh/v1/?token=secret-token')
    assert.equal(redirect.headers.get('referrer-policy'), 'no-referrer')

    const hidden = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/i/${ctx.unpinnedId}`, { redirect: 'manual' })
    assert.equal(hidden.status, 404)
    const hiddenToken = await fetch(`${base}/dsh/p/v1/instances/${ctx.unpinnedId}/token`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
    })
    assert.equal(hiddenToken.status, 404)

    const wrong = await fetch(`${base}/dsh/p/${'x'.repeat(43)}/`, { redirect: 'manual' })
    assert.equal(wrong.status, 404)

    await ctx.state.appendEvent({
      type: 'session.completed',
      instanceId: ctx.pinnedId,
      instanceName: 'web · demo',
      sessionId: 's1',
      reason: 'completed',
    })
    await ctx.state.appendEvent({
      type: 'session.completed',
      instanceId: ctx.unpinnedId,
      instanceName: 'web · hidden',
      sessionId: 's2',
      reason: 'completed',
    })
    const events = await (await fetch(`${base}/v1/events`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
    })).json()
    assert.equal(events.v, 1)
    assert.equal(events.events.some((event) => event.sessionId === 's1'), true)
    assert.equal(events.events.some((event) => event.sessionId === 's2'), false)
  } finally {
    await ctx.close()
  }
})

test('streams SSE and enforces secret rotation', async () => {
  const ctx = await setup()
  const base = ctx.helper.base
  const controller = new AbortController()
  try {
    const response = await fetch(`${base}/v1/stream`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
      signal: controller.signal,
    })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    const first = await reader.read()
    const text = Buffer.from(first.value).toString('utf8')
    assert.match(text, /event: hello/)
    controller.abort()

    const oldSecret = ctx.state.config.secret
    await ctx.state.rotateSecret()
    const oldLink = await fetch(`${base}/dsh/p/${oldSecret}/`, { redirect: 'manual' })
    assert.equal(oldLink.status, 404)
    const newLink = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/`, { redirect: 'manual' })
    assert.equal(newLink.status, 302)
    const old = await fetch(`${base}/v1/status`, {
      headers: { authorization: `Bearer ${'x'.repeat(43)}` },
    })
    assert.equal(old.status, 401)
    const fresh = await fetch(`${base}/v1/status`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
    })
    assert.equal(fresh.status, 200)
  } finally {
    controller.abort()
    await ctx.close()
  }
})

test('resolves aliases and serves under /dsh/p with a custom secret header', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-helper-base-'))
  const probe = createNetServer((socket) => socket.end())
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const dshPort = probe.address().port
  const state = new StateStore({ dir, home: tmpdir(), label: 'helper-base' })
  await state.init()
  const secret = state.config.secret
  const id = 'abc123def456'
  const alias = '999999999999'
  await state.mutateConfig((config) => ({
    ...config,
    pinnedInstanceIds: [id],
    pinnedInitializedAt: new Date().toISOString(),
    instanceAliases: { [alias]: id },
    instancePaths: { [id]: 'v1' },
    settings: {
      ...config.settings,
      routes: [{
        id: 'cf',
        kind: 'external',
        provider: 'cloudflare-tunnel',
        label: 'Cloudflare',
        enabled: true,
        httpsPort: null,
        publicOrigin: 'https://dsh.example.com',
      }],
      primaryRouteId: 'cf',
    },
  }))
  await state.saveInstance({
    id,
    key: 'web:8443',
    name: 'web',
    dshPort,
    path: 'v1',
    state: 'running',
    accessUrl: 'https://dsh.example.com/dsh/v1/?token=t',
    routes: {
      cf: {
        origin: 'https://dsh.example.com',
        accessUrl: 'https://dsh.example.com/dsh/v1/?token=t',
        permanentUrl: null,
        error: null,
      },
    },
    primaryRouteId: 'cf',
    helperBase: 'https://dsh.example.com/dsh/p',
    sessions: { activeSessions: 0, liveSessions: 0, lastActivityAt: null },
  })
  const helper = await startHelper(dir)
  const base = helper.base
  try {
    assert.equal((await fetch(`${base}/dsh/p/healthz`)).status, 200)
    assert.equal((await fetch(`${base}/dsh/p/v1/status`)).status, 401)
    const statusResponse = await fetch(`${base}/dsh/p/v1/status`, {
      headers: { 'x-dsh-mobile-secret': secret },
    })
    assert.equal(statusResponse.status, 200)
    const status = await statusResponse.json()
    assert.equal(status.machine.routes[0].id, 'cf')
    assert.equal(status.instances[0].accessUrl, 'https://dsh.example.com/dsh/v1/?token=t')
    assert.match(status.instances[0].permanentUrl, /\/dsh\/p\/[A-Za-z0-9_-]+\/i\/abc123def456$/)
    const redirect = await fetch(`${base}/dsh/p/${secret}/`, { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), 'https://dsh.example.com/dsh/v1/?token=t')
    const aliased = await fetch(`${base}/dsh/p/${secret}/i/${alias}`, { redirect: 'manual' })
    assert.equal(aliased.status, 302)
    const token = await (await fetch(`${base}/dsh/p/v1/instances/${alias}/token?route=cf`, {
      headers: { 'x-dsh-mobile-secret': secret },
    })).json()
    assert.equal(token.url, 'https://dsh.example.com/dsh/v1/?token=t')
  } finally {
    await helper.close()
    await new Promise((resolve) => probe.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
