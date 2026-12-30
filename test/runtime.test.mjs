/**
 * 文件作用：验证桌面端运行形态识别。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { isDesktopRuntime } from '../src/runtime.js'

test('识别 Electron 桌面端与普通 Node 进程', () => {
  assert.equal(isDesktopRuntime({ versions: { node: '24.0.0' } }), false)
  assert.equal(isDesktopRuntime({}), false)
  assert.equal(isDesktopRuntime({ versions: { node: '24.0.0', electron: '39.0.0' } }), true)
  assert.equal(isDesktopRuntime({ resourcesPath: '/app/resources' }), true)
})
