import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { StateStore } from '../src/state.js'

function fakeContext() {
  const routes = new Map()
  const cleanups = []
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, error() {} },
    webServer: {
      port: 3080,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    connection: {
      authenticatedUrl(base) {
        return `${base.replace(/\/$/, '')}/?token=test-token`
      },
      requestRejection() {
        return undefined
      },
    },
    on(name, listener) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const current = listeners.get(name) ?? []
        listeners.set(name, current.filter((item) => item !== listener))
      }
    },
    effect(callback) {
      const cleanup = callback()
      cleanups.push(cleanup)
      return cleanup
    },
    get(name) {
      if (name === 'webServer') return ctx.webServer
      return undefined
    },
  }
  return { ctx, routes, cleanups, listeners }
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.statusCode = code
      this.headers = headers ?? {}
      return this
    },
    end(body = '') {
      this.body = body
    },
  }
}

test('host plugin boots, registers routes, and reports degraded state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-host-'))
  try {
    const store = new StateStore({ dir, home: tmpdir(), label: 'host-test' })
    await store.init()
    await store.updateConfig((config) => ({
      ...config,
      settings: { ...config.settings, gateway: { ...config.settings.gateway, enabled: false } },
    }))
    const { ctx, routes, cleanups } = fakeContext()
    const previous = process.env.DSH_MOBILE_STATE_DIR
    const previousBin = process.env.DSH_MOBILE_TAILSCALE_BIN
    process.env.DSH_MOBILE_STATE_DIR = dir
    process.env.DSH_MOBILE_TAILSCALE_BIN = '/nonexistent/tailscale'
    try {
      await apply(ctx, {})
      assert.equal(routes.has('/dsh-mobile/api/state'), true)
      assert.equal(routes.has('/dsh-mobile/api/action'), true)
      assert.equal(routes.get('/dsh-mobile/api/state').auth, 'required')
      assert.equal(routes.get('/dsh-mobile/api/action').auth, 'required')
      assert.equal(cleanups.length > 0, true)

      const req = { method: 'GET', headers: {} }
      const res = fakeResponse()
      await routes.get('/dsh-mobile/api/state').handler(req, res)
      // The handler starts async work; allow it to settle.
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(res.statusCode, 200)
      const payload = JSON.parse(res.body)
      assert.equal(payload.ok, true)
      assert.equal(payload.state.instances.length, 1)
      assert.equal(payload.state.setup.required, true)
      assert.equal(payload.state.setup.reasons.includes('gateway-disabled'), true)
      assert.equal(typeof payload.state.setup.details['gateway-disabled'], 'string')
      assert.equal(payload.state.helper.healthy, false)
      assert.equal(payload.state.helper.integrated, true)
      assert.equal(payload.state.instances[0].pinned, true)
      assert.equal(payload.state.environment.tailscale.installed, false)
      const record = payload.state.instances[0]
      assert.equal(record.dshPort, 3080)
      assert.equal(record.publicUrl, undefined)
    } finally {
      for (const cleanup of cleanups.reverse()) {
        if (typeof cleanup === 'function') await cleanup()
      }
      if (previous === undefined) delete process.env.DSH_MOBILE_STATE_DIR
      else process.env.DSH_MOBILE_STATE_DIR = previous
      if (previousBin === undefined) delete process.env.DSH_MOBILE_TAILSCALE_BIN
      else process.env.DSH_MOBILE_TAILSCALE_BIN = previousBin
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
