import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGateway } from '../gateway/gateway.mjs'
import { createPasswordRecord } from '../src/password.js'
import { StateStore } from '../src/state.js'

const PASSWORD = 'test gateway password'
const AUTH = `Basic ${Buffer.from(`dsh:${PASSWORD}`).toString('base64')}`

async function freePort() {
  const server = createNetServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function upstream(handler) {
  const server = createHttpServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-process-'))
  const instance = await upstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, host: req.headers.host, auth: req.headers.authorization ?? null }))
  })
  const port = await freePort()
  const auth = createPasswordRecord(PASSWORD)
  const state = new StateStore({ dir, home: tmpdir(), label: 'gateway-process' })
  await state.init()
  const pinnedId = 'abc123def456'
  const unpinnedId = 'fff123def456'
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
  await state.saveInstance({
    id: pinnedId,
    key: 'web:8443',
    name: 'web · pinned',
    dshPort: instance.port,
    path: 'v1',
    state: 'running',
    accessUrl: 'https://host.tailnet.ts.net:56670/dsh/v1/?token=t',
    routes: {
      tailscale: {
        origin: 'https://host.tailnet.ts.net:56670',
        accessUrl: 'https://host.tailnet.ts.net:56670/dsh/v1/?token=t',
        permanentUrl: null,
        error: null,
      },
    },
    primaryRouteId: 'tailscale',
    sessions: { activeSessions: 0, liveSessions: 0, lastActivityAt: null },
  })
  await state.saveInstance({
    id: unpinnedId,
    key: 'web:9443',
    name: 'web · hidden',
    dshPort: instance.port,
    path: 'v2',
    state: 'running',
  })
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({
    v: 2,
    listen: `127.0.0.1:${port}`,
    enabled: true,
    auth: { user: 'dsh', ...auth },
    targets: { instances: { v1: instance.port } },
  }))
  const gateway = await createGateway({ stateDir: dir, logger: { warn() {}, error() {} } })
  return {
    dir,
    state,
    port,
    gateway,
    instance,
    pinnedId,
    unpinnedId,
    close: async () => {
      await gateway.close()
      await new Promise((resolve) => instance.server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('requires Basic Auth, proxies DSH paths, and serves the helper in-process', async () => {
  const ctx = await setup()
  const base = `http://127.0.0.1:${ctx.port}`
  try {
    assert.equal((await fetch(`${base}/__dsh_gateway/healthz`)).status, 401)
    assert.equal((await fetch(`${base}/__dsh_gateway/healthz`, { headers: { authorization: AUTH } })).status, 200)
    assert.equal((await fetch(`${base}/dsh/v1/`)).status, 401)
    assert.equal((await fetch(`${base}/dsh/v1/`, { headers: { authorization: AUTH } })).status, 200)

    const instance = await (await fetch(`${base}/dsh/v1/api/session?x=1`, {
      headers: { authorization: AUTH },
    })).json()
    assert.equal(instance.path, '/api/session?x=1')
    assert.equal(instance.auth, null)

    const health = await fetch(`${base}/dsh/p/healthz`, { headers: { authorization: AUTH } })
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    // The gateway injects the machine secret, so no custom header is needed
    // beyond the Basic Auth that protects the whole entry.
    const statusResponse = await fetch(`${base}/dsh/p/v1/status`, { headers: { authorization: AUTH } })
    assert.equal(statusResponse.status, 200)
    const status = await statusResponse.json()
    assert.equal(status.instances.length, 1)
    assert.equal(status.instances[0].id, ctx.pinnedId)
    assert.equal(status.instances[0].pinned, true)

    const redirect = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/`, {
      headers: { authorization: AUTH },
      redirect: 'manual',
    })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), 'https://host.tailnet.ts.net:56670/dsh/v1/?token=t')

    const hidden = await fetch(`${base}/dsh/p/${ctx.state.config.secret}/i/${ctx.unpinnedId}`, {
      headers: { authorization: AUTH },
      redirect: 'manual',
    })
    assert.equal(hidden.status, 404)

    const redirectBase = await fetch(`${base}/dsh/v1`, { headers: { authorization: AUTH }, redirect: 'manual' })
    assert.equal(redirectBase.status, 308)
    assert.equal(redirectBase.headers.get('location'), '/dsh/v1/')

    assert.equal((await fetch(`${base}/dsh/v1/`, {
      headers: { authorization: `Basic ${Buffer.from('dsh:wrong').toString('base64')}` },
    })).status, 401)
  } finally {
    await ctx.close()
  }
})

test('proxies WebSocket upgrades through the gateway', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-ws-'))
  const upstreamServer = createNetServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (!buffer.includes('\r\n\r\n')) return
      if (!buffer.startsWith('HTTP/1.1 101')) {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        return
      }
      socket.write(buffer)
    })
  })
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const port = await freePort()
  const auth = createPasswordRecord(PASSWORD)
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({
    v: 2,
    listen: `127.0.0.1:${port}`,
    enabled: true,
    auth: { user: 'dsh', ...auth },
    targets: { instances: { v1: upstreamServer.address().port } },
  }))
  await writeFile(join(dir, 'config.json'), JSON.stringify({ v: 1, machineId: 'm1', secret: 's'.repeat(43) }))
  const gateway = await createGateway({ stateDir: dir, logger: { warn() {}, error() {} } })
  try {
    const result = await new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write([
          'GET /dsh/v1/ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: ${AUTH}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'))
      })
      let text = ''
      socket.on('data', (chunk) => {
        text += chunk.toString('utf8')
        if (text.includes('HTTP/1.1 101')) {
          socket.write('hello')
          setTimeout(() => {
            socket.destroy()
            resolve(text)
          }, 100)
        }
      })
      socket.on('error', reject)
      setTimeout(() => {
        socket.destroy()
        resolve(text)
      }, 3000)
      socket.on('close', () => resolve(text))
    })
    assert.match(result, /101 Switching Protocols/)
  } finally {
    await gateway.close()
    await new Promise((resolve) => upstreamServer.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
