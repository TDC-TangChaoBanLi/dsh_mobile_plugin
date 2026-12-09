import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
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

async function setup(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-process-'))
  const instance = await upstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      path: req.url,
      host: req.headers.host,
      auth: req.headers.authorization ?? null,
      via: req.headers['x-dsh-mobile-via-gateway'] ?? null,
    }))
  })
  const port = await freePort()
  const auth = await createPasswordRecord(PASSWORD)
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
    v: 3,
    machineId: 'machine-test',
    listen: `127.0.0.1:${port}`,
    enabled: true,
    auth: { user: 'dsh', ...auth },
    security: options.security,
    hosts: options.hosts,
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

function requestWithHost(port, path, host, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: { host, ...headers },
    }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk.toString('utf8') })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', reject)
    request.end()
  })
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
    assert.equal(instance.via, '1')

    const health = await fetch(`${base}/dsh/p/healthz`, { headers: { authorization: AUTH } })
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    // The helper requires the machine secret; gateway Basic Auth alone is not enough.
    const withoutSecret = await fetch(`${base}/dsh/p/v1/status`, { headers: { authorization: AUTH } })
    assert.equal(withoutSecret.status, 401)
    const statusResponse = await fetch(`${base}/dsh/p/v1/status`, {
      headers: {
        authorization: AUTH,
        'x-dsh-mobile-secret': ctx.state.config.secret,
      },
    })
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

test('strips a client-supplied gateway marker', async () => {
  const ctx = await setup()
  const base = `http://127.0.0.1:${ctx.port}`
  try {
    const response = await fetch(`${base}/dsh/v1/api/session`, {
      headers: {
        authorization: AUTH,
        'x-dsh-mobile-via-gateway': '0',
      },
    })
    const body = await response.json()
    assert.equal(body.via, '1')
  } finally {
    await ctx.close()
  }
})

test('rejects unknown Host and keeps serving', async () => {
  const ctx = await setup({ hosts: ['host.tailnet.ts.net'] })
  try {
    const rejected = await requestWithHost(ctx.port, '/dsh/v1/', 'evil.example', { authorization: AUTH })
    assert.equal(rejected.status, 421)
    const health = await fetch(`http://127.0.0.1:${ctx.port}/__dsh_gateway/healthz`)
    assert.equal(health.status, 401)
  } finally {
    await ctx.close()
  }
})

test('does not crash on a malformed Host', async () => {
  const ctx = await setup()
  try {
    const result = await new Promise((resolve, reject) => {
      const socket = connect(ctx.port, '127.0.0.1', () => {
        socket.write('GET / HTTP/1.1\r\nHost: [bad\r\nConnection: close\r\n\r\n')
      })
      let text = ''
      socket.on('data', (chunk) => { text += chunk.toString('utf8') })
      socket.on('close', () => resolve(text))
      socket.on('error', reject)
    })
    assert.match(result, /HTTP\/1\.1 (400|431)/)
    const health = await fetch(`http://127.0.0.1:${ctx.port}/__dsh_gateway/healthz`)
    assert.equal(health.status, 401)
  } finally {
    await ctx.close()
  }
})

test('rejects an oversized request body', async () => {
  const ctx = await setup({ security: { maxBodyBytes: 1024 } })
  const base = `http://127.0.0.1:${ctx.port}`
  try {
    const response = await fetch(`${base}/dsh/v1/upload`, {
      method: 'POST',
      headers: { authorization: AUTH, 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(2048),
    })
    assert.equal(response.status, 413)
  } finally {
    await ctx.close()
  }
})

test('locks out failed password attempts and records an event', async () => {
  const ctx = await setup({
    security: { maxFailedAttempts: 2, lockoutMs: 1000, failureWindowMs: 60000 },
  })
  const base = `http://127.0.0.1:${ctx.port}`
  const wrong = `Basic ${Buffer.from('dsh:wrong password').toString('base64')}`
  try {
    assert.equal((await fetch(`${base}/dsh/v1/`, { headers: { authorization: wrong } })).status, 401)
    const locked = await fetch(`${base}/dsh/v1/`, { headers: { authorization: wrong } })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers.get('retry-after')) >= 1)
    assert.equal((await fetch(`${base}/__dsh_gateway/healthz`)).status, 401)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const events = (await readFile(join(ctx.dir, 'events.jsonl'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line))
    const attack = events.find((event) => event.type === 'security.auth_attack')
    assert.ok(attack)
    assert.equal(attack.machineId, 'machine-test')
    const status = JSON.parse(await readFile(join(ctx.dir, 'gateway-status.json'), 'utf8'))
    assert.equal(status.security.enabled, true)
    assert.ok(status.security.counters.authFailures >= 1)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const helperEvents = await (await fetch(`${base}/dsh/p/v1/events`, {
      headers: { authorization: AUTH, 'x-dsh-mobile-secret': ctx.state.config.secret },
    })).json()
    assert.ok(helperEvents.events.some((event) => event.type === 'security.auth_attack'))
  } finally {
    await ctx.close()
  }
})

test('records a scan event for many unknown paths', async () => {
  const ctx = await setup({ security: { scanThreshold: 2, scanWindowMs: 60000 } })
  const base = `http://127.0.0.1:${ctx.port}`
  try {
    await fetch(`${base}/not-a-route`, { headers: { authorization: AUTH } })
    await fetch(`${base}/another-missing-route`, { headers: { authorization: AUTH } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const events = (await readFile(join(ctx.dir, 'events.jsonl'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line))
    assert.ok(events.some((event) => event.type === 'security.scan'))
  } finally {
    await ctx.close()
  }
})

test('opens a breaker under sustained requests and records an event', async () => {
  const ctx = await setup({
    security: {
      maxRequestsPerSecond: 1,
      requestBurst: 1,
      overloadWindowMs: 60000,
      overloadRejections: 2,
      breakerCooldownMs: 60000,
    },
  })
  const base = `http://127.0.0.1:${ctx.port}`
  try {
    const statuses = []
    for (let index = 0; index < 4; index += 1) {
      statuses.push((await fetch(`${base}/dsh/v1/`, { headers: { authorization: AUTH } })).status)
    }
    assert.ok(statuses.includes(503))
    await new Promise((resolve) => setTimeout(resolve, 100))
    const events = (await readFile(join(ctx.dir, 'events.jsonl'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line))
    assert.ok(events.some((event) => event.type === 'security.overload'))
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
  const auth = await createPasswordRecord(PASSWORD)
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
