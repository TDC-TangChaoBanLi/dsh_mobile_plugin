import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ServeManager } from '../src/serve.js'
import { StateStore } from '../src/state.js'

async function fixture(mappings = []) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-serve-'))
  const state = new StateStore({ dir, home: tmpdir(), label: 'test' })
  await state.init()
  const added = []
  const removed = []
  const env = {
    serveStatus: async () => ({ ok: true, mappings, error: null, errorKind: null }),
    addServe: async (port, target) => {
      added.push({ port, target })
      return { ok: true }
    },
    removeServe: async (port) => {
      removed.push(port)
      return { ok: true }
    },
  }
  const serve = new ServeManager({ state, env })
  return { dir, state, env, added, removed, serve }
}

test('allocates helper 443 and instance 8443/10000', async () => {
  const ctx = await fixture()
  try {
    const result = await ctx.serve.reconcile({
      helperPort: 39765,
      instances: [{ id: 'aaa111', dshPort: 3080 }, { id: 'bbb222', dshPort: 3081 }],
    })
    assert.equal(result.helperHttpsPort, 443)
    assert.equal(result.instancePorts.aaa111, 8443)
    assert.equal(result.instancePorts.bbb222, 10000)
    assert.deepEqual(ctx.added, [
      { port: 443, target: 39765 },
      { port: 8443, target: 3080 },
      { port: 10000, target: 3081 },
    ])
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('skips an external rule and adopts an already-correct mapping', async () => {
  const mappings = [
    { port: 443, mount: '/', targetPort: 39765, proxy: 'http://127.0.0.1:39765' },
    { port: 8443, mount: '/', targetPort: 9999, proxy: 'http://127.0.0.1:9999' },
  ]
  const ctx = await fixture(mappings)
  try {
    const result = await ctx.serve.reconcile({ helperPort: 39765, instances: [{ id: 'aaa111', dshPort: 3080 }] })
    assert.equal(result.helperHttpsPort, 443)
    assert.equal(result.instancePorts.aaa111, 10000)
    assert.deepEqual(ctx.added, [{ port: 10000, target: 3080 }])
    assert.equal(result.helperHttpsPort, 443)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('reuses a saved mapping with a matching target', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.updateConfig((config) => ({
      ...config,
      ports: { ...config.ports, helperHttps: 443, instances: { aaa111: 8443 } },
    }))
    await ctx.state.saveServe({
      v: 1,
      owned: [
        { kind: 'helper', key: 'helper', httpsPort: 443, targetPort: 39765 },
        { kind: 'instance', key: 'aaa111', httpsPort: 8443, targetPort: 3080 },
      ],
    })
    const envMappings = [
      { port: 443, mount: '/', targetPort: 39765, proxy: 'http://127.0.0.1:39765' },
      { port: 8443, mount: '/', targetPort: 3080, proxy: 'http://127.0.0.1:3080' },
    ]
    ctx.env.serveStatus = async () => ({ ok: true, mappings: envMappings, error: null, errorKind: null })
    const result = await ctx.serve.reconcile({ helperPort: 39765, instances: [{ id: 'aaa111', dshPort: 3080 }] })
    assert.equal(result.helperHttpsPort, 443)
    assert.equal(result.instancePorts.aaa111, 8443)
    assert.deepEqual(ctx.added, [])
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('removeOwned removes only matching targets', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.saveServe({
      v: 1,
      owned: [
        { kind: 'helper', key: 'helper', httpsPort: 443, targetPort: 39765 },
        { kind: 'instance', key: 'aaa111', httpsPort: 8443, targetPort: 3080 },
      ],
    })
    ctx.env.serveStatus = async () => ({
      ok: true,
      error: null,
      errorKind: null,
      mappings: [
        { port: 443, mount: '/', targetPort: 39765, proxy: 'http://127.0.0.1:39765' },
        { port: 8443, mount: '/', targetPort: 9999, proxy: 'http://127.0.0.1:9999' },
      ],
    })
    const result = await ctx.serve.removeOwned()
    assert.deepEqual(result.removed.map((entry) => entry.httpsPort), [443])
    assert.deepEqual(ctx.removed, [443])
    assert.equal(result.skipped[0].reason, 'target-changed')
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('moves the helper off an external port without colliding with an instance', async () => {
  const mappings = [
    { port: 443, mount: '/', targetPort: 9999, proxy: 'http://127.0.0.1:9999' },
  ]
  const ctx = await fixture(mappings)
  try {
    const result = await ctx.serve.reconcile({ helperPort: 39765, instances: [{ id: 'aaa111', dshPort: 3080 }] })
    assert.equal(result.helperHttpsPort, 8443)
    assert.equal(result.instancePorts.aaa111, 10000)
    assert.deepEqual(ctx.added, [
      { port: 8443, target: 39765 },
      { port: 10000, target: 3080 },
    ])
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('manual mode uses configured ports without touching Tailscale', async () => {
  const ctx = await fixture()
  try {
    await ctx.state.updateConfig((config) => ({
      ...config,
      settings: {
        ...config.settings,
        manual: {
          enabled: true,
          host: 'manual.ts.net',
          helperHttpsPort: 10001,
          instanceHttpsPorts: { aaa111: 10000 },
        },
      },
    }))
    let tailscaleCalls = 0
    ctx.env.serveStatus = async () => { tailscaleCalls += 1; throw new Error('must not be called') }
    const result = await ctx.serve.reconcile({ helperPort: 39765, instances: [{ id: 'aaa111', dshPort: 3080 }] })
    assert.equal(result.manual, true)
    assert.equal(result.helperHttpsPort, 10001)
    assert.equal(result.instancePorts.aaa111, 10000)
    assert.equal(tailscaleCalls, 0)
    assert.deepEqual(ctx.added, [])
    const snapshot = await ctx.serve.snapshot({ helperPort: 39765, instances: [{ id: 'aaa111', dshPort: 3080 }] })
    assert.equal(snapshot.manual, true)
    assert.equal(snapshot.helper.targetPort, 39765)
    assert.equal(snapshot.instances.aaa111.httpsPort, 10000)
    assert.equal((await ctx.serve.removeOwned()).manual, true)
    assert.equal(tailscaleCalls, 0)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})
