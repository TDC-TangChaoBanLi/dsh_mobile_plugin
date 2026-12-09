import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isDshCommand,
  isRecordLive,
  staleAfterMs,
} from '../src/liveness.js'

test('recognizes a DSH CLI command and rejects plugin processes', () => {
  assert.equal(isDshCommand('/usr/bin/node\u0000/usr/local/bin/dsh\u0000web\u0000--port\u00003090'), true)
  assert.equal(isDshCommand('/usr/bin/node\u0000/home/me/bin/dsh\u0000--profile\u0000web'), true)
  assert.equal(isDshCommand('/usr/bin/node\u0000/home/me/.dsh/profiles/web/node_modules/dsh-mobile-remote/helper/helper.mjs'), false)
  assert.equal(isDshCommand('/usr/bin/node\u0000/home/me/.dsh/profiles/web/node_modules/dsh-mobile-remote/gateway/gateway.mjs'), false)
  assert.equal(isDshCommand('/usr/bin/node\u0000/home/me/node_modules/dsh-mobile-remote/helper/helper.mjs'), false)
  assert.equal(isDshCommand('bash\u0000-c\u0000grep dsh'), false)
})

test('uses heartbeat and PID liveness', () => {
  const now = Date.now()
  assert.equal(isRecordLive({ state: 'running', updatedAt: new Date(now).toISOString() }, { now }), true)
  assert.equal(isRecordLive({ state: 'stopped', updatedAt: new Date(now).toISOString() }, { now }), false)
  assert.equal(isRecordLive({
    state: 'running',
    updatedAt: new Date(now - staleAfterMs(10000) - 1000).toISOString(),
  }, { now }), false)
  assert.equal(isRecordLive({
    state: 'running',
    updatedAt: new Date(now).toISOString(),
    pid: 99999999,
  }, { now }), false)
  assert.equal(isRecordLive({ state: 'running', updatedAt: new Date(now).toISOString(), pid: process.pid }, {
    now,
    pidCheck: false,
  }), true)
})

test('stale threshold grows with the heartbeat interval', () => {
  assert.equal(staleAfterMs(1000), 35000)
  assert.equal(staleAfterMs(20000), 60000)
})
