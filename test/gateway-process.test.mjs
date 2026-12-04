import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGateway } from '../gateway/gateway.mjs'
import { createPasswordRecord } from '../src/password.js'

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
  const helper = await upstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`helper:${req.url}:${req.headers['x-dsh-mobile-secret'] ?? ''}`)
  })
  const port = await freePort()
  const auth = createPasswordRecord(PASSWORD)
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({
    v: 1,
    listen: `127.0.0.1:${port}`,
    helperBasePath: '/dsh/v1/p',
    auth: { user: 'dsh', ...auth },
    targets: { helper: helper.port, instances: { v1: instance.port } },
  }))
  const gateway = await createGateway({ stateDir: dir, logger: { warn() {}, error() {} } })
  return {
    dir,
    port,
    gateway,
    instance,
    helper,
    close: async () => {
      await gateway.close()
      await new Promise((resolve) => instance.server.close(resolve))
      await new Promise((resolve) => helper.server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('requires Basic Auth and routes paths to the right loopback service', async () => {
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

    const helper = await (await fetch(`${base}/dsh/v1/p/healthz`, {
      headers: { authorization: AUTH, 'x-dsh-mobile-secret': 'machine-secret' },
    })).text()
    assert.equal(helper, 'helper:/dsh/v1/p/healthz:machine-secret')

    const redirect = await fetch(`${base}/dsh/v1`, { headers: { authorization: AUTH }, redirect: 'manual' })
    assert.equal(redirect.status, 308)
    assert.equal(redirect.headers.get('location'), '/dsh/v1/')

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
    v: 1,
    listen: `127.0.0.1:${port}`,
    helperBasePath: '/dsh/v1/p',
    auth: { user: 'dsh', ...auth },
    targets: { helper: null, instances: { v1: upstreamServer.address().port } },
  }))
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
