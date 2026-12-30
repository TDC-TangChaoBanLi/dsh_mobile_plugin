/**
 * 文件作用：验证网关 Supervisor 能把子进程的启动失败转成带原因的错误。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { GatewaySupervisor } from '../src/gateway-supervisor.js'
import { StateStore } from '../src/state.js'

test('classifies a child process that exits on a busy port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-supervisor-'))
  try {
    const state = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
    await state.init()
    await state.updateConfig((config) => ({
      ...config,
      settings: {
        ...config.settings,
        gateway: { ...config.settings.gateway, listen: '127.0.0.1:39770' },
      },
    }))
    const gatewayPath = join(dir, 'fake-gateway.mjs')
    await writeFile(gatewayPath, [
      "console.error('[dsh-mobile-gateway] Error: listen EADDRINUSE: address already in use 127.0.0.1:39770')",
      'process.exit(1)',
      '',
    ].join('\n'))
    const supervisor = new GatewaySupervisor({
      state,
      gatewayPath,
      logger: { warn() {}, error() {} },
    })
    await assert.rejects(supervisor.ensure(), (error) => {
      assert.equal(error.gatewayKind, 'gateway-port-in-use')
      assert.match(error.message, /39770/)
      return true
    })
    const status = await supervisor.status()
    assert.equal(status.errorKind, 'gateway-port-in-use')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('does not adopt a gateway.pid from an older gateway version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-version-'))
  try {
    const state = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
    await state.init()
    const supervisor = new GatewaySupervisor({ state, logger: { warn() {}, error() {} } })
    assert.equal(await supervisor.adopt({ port: 39770, pid: 1, version: '0.1.0' }), false)
    assert.equal(await supervisor.adopt({ port: 65533, pid: 1, version: '0.4.0' }), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stops the gateway it spawned on desktop shutdown but not an adopted one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-remote-supervisor-'))
  try {
    const state = new StateStore({ dir, home: tmpdir(), label: 'supervisor-test' })
    await state.init()
    const gatewayPath = join(dir, 'gateway.mjs')
    await writeFile(gatewayPath, [
      "import { writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "import { createServer } from 'node:http'",
      "const stateDir = process.argv[process.argv.indexOf('--state-dir') + 1]",
      "const server = createServer((req, res) => res.end('ok'))",
      "server.listen(0, '127.0.0.1', () => {",
      "  const port = server.address().port",
      "  writeFileSync(join(stateDir, 'gateway.pid'), JSON.stringify({",
      "    v: 1, pid: process.pid, port, host: '127.0.0.1',",
      "    version: process.env.DSH_MOBILE_GATEWAY_VERSION, startedAt: new Date().toISOString(),",
      "  }))",
      "  console.log('listening on ' + port)",
      "})",
      "process.on('SIGTERM', () => { server.close(() => process.exit(0)) })",
      '',
    ].join('\n'))
    const supervisor = new GatewaySupervisor({
      state,
      gatewayPath,
      logger: { warn() {}, error() {} },
      tieToParent: true,
    })
    const status = await supervisor.ensure()
    assert.equal(status.running, true)
    const saved = await state.loadGatewayState()
    assert.equal(saved.pid, status.pid)
    assert.equal(await supervisor.stopOwned(), true)
    assert.equal(await supervisor.stopOwned(), false)
    assert.equal(await state.loadGatewayState(), null)
    await assert.rejects(readFile(join(dir, 'gateway.pid'), 'utf8'))

    // 另一个 DSH 进程已经启动并登记了网关时，本进程只接管而不拥有它。
    const external = spawn(process.execPath, [gatewayPath, '--state-dir', dir], {
      stdio: 'ignore',
      env: { ...process.env, DSH_MOBILE_GATEWAY_VERSION: '0.5.3' },
    })
    try {
      let externalState = null
      for (let attempt = 0; attempt < 100; attempt += 1) {
        externalState = await state.loadGatewayState().catch(() => null)
        if (externalState?.pid === external.pid) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(externalState?.pid, external.pid)
      const second = new GatewaySupervisor({
        state,
        gatewayPath,
        logger: { warn() {}, error() {} },
        tieToParent: true,
      })
      const adoptedStatus = await second.ensure()
      assert.equal(adoptedStatus.running, true)
      assert.equal(adoptedStatus.pid, external.pid)
      assert.equal(await second.stopOwned(), false)
      assert.equal((await state.loadGatewayState())?.pid, adoptedStatus.pid)
      await second.stop()
      assert.equal(await state.loadGatewayState(), null)
    } finally {
      if (external.exitCode === null) external.kill('SIGKILL')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
