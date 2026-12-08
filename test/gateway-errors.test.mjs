/**
 * 文件作用：验证网关启动失败分类规则能识别常见错误并生成可展示的提示。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyGatewayFailure } from '../src/gateway-errors.js'

test('classifies an occupied port and keeps the listen address', () => {
  const result = classifyGatewayFailure({
    logLines: ['[dsh-mobile-gateway] Error: listen EADDRINUSE: address already in use 127.0.0.1:39770'],
    listen: '127.0.0.1:39770',
    exited: true,
  })
  assert.equal(result.kind, 'gateway-port-in-use')
  assert.match(result.message, /39770/)
  assert.match(result.message, /端口已被占用/)
})

test('classifies permission and address failures', () => {
  const permission = classifyGatewayFailure({
    logLines: ['Error: listen EACCES: permission denied 127.0.0.1:39770'],
    listen: '127.0.0.1:39770',
    exited: true,
  })
  assert.equal(permission.kind, 'gateway-port-permission')

  const address = classifyGatewayFailure({
    logLines: ['Error: listen EADDRNOTAVAIL: address not available 127.0.0.1:39770'],
    listen: '127.0.0.1:39770',
    exited: true,
  })
  assert.equal(address.kind, 'gateway-listen-failed')
})

test('classifies module and Node-mode failures', () => {
  const moduleFailure = classifyGatewayFailure({
    logLines: ["Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/gateway.mjs'"],
    exited: true,
  })
  assert.equal(moduleFailure.kind, 'gateway-module-failed')

  const nodeMode = classifyGatewayFailure({
    logLines: ['ELECTRON_RUN_AS_NODE is not supported by this build'],
    exited: true,
  })
  assert.equal(nodeMode.kind, 'gateway-run-as-node-failed')
})

test('distinguishes an immediate exit from a timeout', () => {
  const exited = classifyGatewayFailure({ logLines: [], exited: true })
  assert.equal(exited.kind, 'gateway-process-exited')
  assert.match(exited.message, /ELECTRON_RUN_AS_NODE/)

  const timeout = classifyGatewayFailure({ logLines: [], listen: '127.0.0.1:39770', exited: false })
  assert.equal(timeout.kind, 'gateway-not-listening')
  assert.match(timeout.message, /39770/)
})

test('classifies lock timeout and generic log errors', () => {
  const lock = classifyGatewayFailure({
    logLines: ['Error: timed out waiting for lock /tmp/locks/gateway.lock'],
    exited: true,
  })
  assert.equal(lock.kind, 'gateway-lock-timeout')

  const generic = classifyGatewayFailure({
    logLines: ['some unexpected startup error'],
    exited: true,
  })
  assert.equal(generic.kind, 'gateway-process-exited')
  assert.match(generic.message, /gateway\.log/)
})
