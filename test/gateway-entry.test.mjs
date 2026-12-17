/**
 * 文件作用：验证网关通过符号链接路径启动时仍能识别为主入口。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const gatewayPath = fileURLToPath(new URL('../gateway/gateway.mjs', import.meta.url))

test('通过符号链接启动的网关仍作为主入口监听', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-gateway-entry-'))
  const stateDir = join(dir, 'state')
  const link = join(dir, 'gateway-link.mjs')
  await mkdir(stateDir)
  await symlink(gatewayPath, link)
  await writeFile(join(stateDir, 'gateway.json'), JSON.stringify({
    v: 3,
    listen: '127.0.0.1:0',
    enabled: true,
    hosts: [],
    targets: { instances: {} },
  }))
  const child = spawn(process.execPath, [link, '--state-dir', stateDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let failed
  let stopWaiting = () => {}
  const started = new Promise((resolve, reject) => {
    const onData = (chunk) => {
      output += chunk
      if (output.includes('listening on')) {
        stopWaiting()
        resolve()
      }
    }
    const onExit = (code) => {
      stopWaiting()
      reject(new Error(`网关提前退出（${code}）：${output}`))
    }
    const timer = setTimeout(() => {
      stopWaiting()
      reject(new Error(`网关没有在限定时间内开始监听：${output}`))
    }, 5000)
    stopWaiting = () => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.stderr.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', onExit)
  })
  try {
    await started
    assert.equal(child.exitCode, null)
  } catch (error) {
    failed = error
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise((resolve) => child.once('exit', resolve))
    }
    await rm(dir, { recursive: true, force: true })
  }
  if (failed) throw failed
})
