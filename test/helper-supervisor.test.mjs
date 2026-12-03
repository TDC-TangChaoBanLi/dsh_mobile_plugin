import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HelperSupervisor } from '../src/helper-supervisor.js'
import { StateStore } from '../src/state.js'

const logger = { warn() {}, error() {}, info() {} }

test('two DSH instances starting together share one helper', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-supervisor-'))
  const first = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
  await first.init()
  const second = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
  await second.init()
  const a = new HelperSupervisor({ state: first, logger })
  const b = new HelperSupervisor({ state: second, logger })
  try {
    const [statusA, statusB] = await Promise.all([a.ensure(), b.ensure()])
    assert.equal(statusA.running, true)
    assert.equal(statusB.running, true)
    assert.equal(statusA.port, statusB.port)
    assert.equal(statusA.pid, statusB.pid)
  } finally {
    await a.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('supervisor persists the free port chosen after a conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-supervisor-port-'))
  const blocker = createServer((socket) => socket.end())
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const occupied = blocker.address().port
  const state = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
  await state.init()
  await state.updateConfig((config) => ({
    ...config,
    ports: { ...config.ports, helperHttp: occupied },
  }))
  const supervisor = new HelperSupervisor({ state, logger })
  try {
    const status = await supervisor.ensure()
    assert.equal(status.running, true)
    assert.notEqual(status.port, occupied)
    assert.equal(state.config.ports.helperHttp, status.port)
    assert.equal((await state.loadHelperState()).port, status.port)
  } finally {
    await supervisor.stop()
    await new Promise((resolve) => blocker.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
