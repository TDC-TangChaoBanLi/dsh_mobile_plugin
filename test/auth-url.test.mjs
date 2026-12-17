/**
 * 文件作用：验证兼容旧版和新版 DSH 的登录令牌地址解析。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveAuthenticatedUrl } from '../src/auth-url.js'

test('优先使用旧版 connection.authenticatedUrl', () => {
  const calls = []
  const ctx = {
    connection: {
      authenticatedUrl(base) {
        calls.push(base)
        return `${base}?token=legacy`
      },
    },
    webServer: {},
    emit() {
      throw new Error('不应在旧接口可用时触发入口事件')
    },
  }
  assert.equal(resolveAuthenticatedUrl(ctx, 'http://127.0.0.1:3080/'), 'http://127.0.0.1:3080/?token=legacy')
  assert.deepEqual(calls, ['http://127.0.0.1:3080/'])
})

test('新版 DSH 通过 webserver/entry-url 收集带令牌入口', () => {
  const base = 'http://127.0.0.1:3080/'
  const webServer = { port: 3080 }
  let emitted = null
  const ctx = {
    connection: {},
    webServer,
    emit(thisArg, name, baseUrl, entries) {
      emitted = { thisArg, name, baseUrl }
      entries.push({ label: '其他入口', url: 'https://example.com/?token=other', open: true })
      entries.push({ label: 'dsh web', url: `${base}?token=new-token`, open: true })
    },
  }
  assert.equal(resolveAuthenticatedUrl(ctx, base), `${base}?token=new-token`)
  assert.equal(emitted.thisArg, webServer)
  assert.equal(emitted.name, 'webserver/entry-url')
  assert.equal(emitted.baseUrl, base)
})

test('没有匹配的令牌入口时给出明确错误', () => {
  const base = 'http://127.0.0.1:3080/'
  const ctx = {
    webServer: {},
    emit(_thisArg, _name, _baseUrl, entries) {
      entries.push({ label: '没有令牌', url: base, open: true })
      entries.push({ label: '重复令牌', url: `${base}?token=a&token=b`, open: true })
      entries.push({ label: '路径不同', url: 'http://127.0.0.1:3080/other/?token=c', open: true })
    },
  }
  assert.throws(
    () => resolveAuthenticatedUrl(ctx, base),
    /当前 DSH 没有提供带登录令牌的入口地址/,
  )
})

test('入口事件监听器报错时保留原因', () => {
  const ctx = {
    webServer: {},
    emit() {
      throw new Error('boom')
    },
  }
  assert.throws(
    () => resolveAuthenticatedUrl(ctx, 'http://127.0.0.1:3080/'),
    /读取 DSH 登录入口失败：boom/,
  )
})
