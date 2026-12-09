/**
 * 文件作用：验证网关 Supervisor 能把子进程的启动失败转成带原因的错误。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
