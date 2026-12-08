import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHelper } from '../helper/helper.mjs'
import { StateStore } from '../src/state.js'

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-helper-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'helper-test' })
  await state.init()
  const probe = createServer((socket) => socket.end())
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const dshPort = probe.address().port
  const instance = {
    id: 'abc123def456',
    name: 'web · demo',
    dshPort,
    httpsPort: 8443,
    state: 'running',
    accessUrl: 'https://host.tailnet.ts.net:8443/?token=secret-token',
    sessions: { activeSessions: 1, liveSessions: 2, lastActivityAt: new Date().toISOString() },
    tailnetHost: 'host.tailnet.ts.net',
  }
  await state.saveInstance(instance)
  const helper = await createHelper({ stateDir: dir, port: 0 })
  return {
    dir,
    state,
    helper,
    dshPort,
    close: async () => {
      await helper.close()
      await new Promise((resolve) => probe.close(resolve))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('exposes health, status, auth, redirects and events', async () => {
  const ctx = await setup()
  const base = `http://127.0.0.1:${ctx.helper.port}`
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
    assert.equal(status.instances[0].online, true)
    assert.equal(status.instances[0].activeSessions, 1)
    assert.match(status.instances[0].permanentUrl, /\/dsh\/p\/[A-Za-z0-9_-]+\/i\/abc123def456$/)

    const redirect = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/`, { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), 'https://host.tailnet.ts.net:8443/?token=secret-token')
    assert.equal(redirect.headers.get('referrer-policy'), 'no-referrer')

    const wrong = await fetch(`${base}/dsh/p/${'x'.repeat(43)}/`, { redirect: 'manual' })
    assert.equal(wrong.status, 404)

    const oldPath = await fetch(`${base}/p/${ctx.state.config.secret}/`, { redirect: 'manual' })
    assert.equal(oldPath.status, 404)

    await ctx.state.appendEvent({
      type: 'session.completed',
      instanceId: 'abc123def456',
      instanceName: 'web · demo',
      sessionId: 's1',
      reason: 'completed',
    })
    const events = await (await fetch(`${base}/v1/events`, {
      headers: { authorization: `Bearer ${ctx.state.config.secret}` },
    })).json()
    assert.equal(events.v, 1)
    assert.equal(events.events.some((event) => event.type === 'session.completed'), true)
  } finally {
    await ctx.close()
  }
})

test('falls back to a free port when the preferred port is occupied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-helper-port-'))
  const blocker = createServer((socket) => socket.end())
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const occupied = blocker.address().port
  const helper = await createHelper({ stateDir: dir, port: occupied, logger: { warn() {} } })
  try {
    assert.notEqual(helper.port, occupied)
    const health = await fetch(`http://127.0.0.1:${helper.port}/healthz`)
    assert.equal(health.status, 200)
  } finally {
    await helper.close()
    await new Promise((resolve) => blocker.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('streams SSE and enforces secret rotation', async () => {
  const ctx = await setup()
  const base = `http://127.0.0.1:${ctx.helper.port}`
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

    await ctx.state.rotateSecret()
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

test('serves under /dsh/p with custom secret header and route links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-helper-base-'))
  const probe = createServer((socket) => socket.end())
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const dshPort = probe.address().port
  const state = new StateStore({ dir, home: tmpdir(), label: 'helper-base' })
  await state.init()
  const secret = state.config.secret
  await state.updateConfig((config) => ({
    ...config,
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
  const instance = {
    id: 'abc123def456',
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
  }
  await state.saveInstance(instance)
  const helper = await createHelper({ stateDir: dir, port: 0 })
  const base = `http://127.0.0.1:${helper.port}`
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
    const token = await (await fetch(`${base}/dsh/p/v1/instances/abc123def456/token?route=cf`, {
      headers: { 'x-dsh-mobile-secret': secret },
    })).json()
    assert.equal(token.url, 'https://dsh.example.com/dsh/v1/?token=t')
  } finally {
    await helper.close()
    await new Promise((resolve) => probe.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
