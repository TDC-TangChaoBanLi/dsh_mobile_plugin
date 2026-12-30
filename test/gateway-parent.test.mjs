/**
 * 文件作用：验证桌面端网关会随父进程或私有 IPC 通道关闭而退出。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const gatewayPath = fileURLToPath(new URL('../gateway/gateway.mjs', import.meta.url))

async function prepare() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-parent-'))
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({
    v: 3,
    listen: '127.0.0.1:0',
    enabled: true,
    hosts: [],
    targets: { instances: {} },
  }))
  return dir
}

function waitListening(child) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`网关没有在限定时间内监听：${output}`))
    }, 5000)
    const onData = (chunk) => {
      output += chunk
      if (!output.includes('listening on')) return
      cleanup()
      resolve()
    }
    const onExit = (code) => {
      cleanup()
      reject(new Error(`网关提前退出（${code}）：${output}`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.stderr.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', onExit)
  })
}

function waitExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('网关没有在限定时间内退出'))
    }, timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

test('desktop gateway exits when its private IPC channel closes', async () => {
  const dir = await prepare()
  const child = spawn(process.execPath, [gatewayPath, '--state-dir', dir], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, DSH_MOBILE_PARENT_PID: String(process.pid) },
  })
  try {
    await waitListening(child)
    assert.equal(child.exitCode, null)
    child.disconnect()
    const code = await waitExit(child)
    assert.equal(code, 0)
    await assert.rejects(readFile(join(dir, 'gateway.pid'), 'utf8'))
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})

test('desktop gateway exits when its parent PID disappears', async () => {
  const dir = await prepare()
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const child = spawn(process.execPath, [gatewayPath, '--state-dir', dir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_MOBILE_PARENT_PID: String(parent.pid) },
  })
  try {
    await waitListening(child)
    parent.kill('SIGKILL')
    await new Promise((resolve) => parent.once('exit', resolve))
    const code = await waitExit(child, 5000)
    assert.equal(code, 0)
    await assert.rejects(readFile(join(dir, 'gateway.pid'), 'utf8'))
  } finally {
    if (parent.exitCode === null) parent.kill('SIGKILL')
    if (child.exitCode === null) child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})
