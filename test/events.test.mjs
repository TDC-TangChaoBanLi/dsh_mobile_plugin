import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { isSubagentSession, mapTurnEnd, mapUserWait, SessionTracker } from '../src/events.js'

function fakeContext() {
  const emitter = new EventEmitter()
  return {
    emitter,
    ctx: {
      on(name, listener) {
        emitter.on(name, listener)
        return () => emitter.off(name, listener)
      },
      get() {
        return undefined
      },
    },
  }
}

test('maps turn-end reasons', () => {
  assert.equal(mapTurnEnd({ kind: 'completed' }), 'session.completed')
  assert.equal(mapTurnEnd({ kind: 'error' }), 'session.anomaly')
  assert.equal(mapTurnEnd({ kind: 'aborted' }), 'session.anomaly')
  assert.equal(mapTurnEnd({ kind: 'forked' }), null)
})

test('tracks active sessions and appends completion events', () => {
  const { emitter, ctx } = fakeContext()
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  const session = { id: 'session-1' }
  emitter.emit('session/created', session)
  emitter.emit('session/event', session, { type: 'turn/start', data: {} })
  assert.equal(tracker.metrics().activeSessions, 1)
  emitter.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(tracker.metrics().activeSessions, 0)
  return new Promise((resolve) => setImmediate(() => {
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'session.completed')
    assert.equal(events[0].sessionId, 'session-1')
    tracker.detach()
    resolve()
  }))
})

test('does not notify for subagent sessions', () => {
  const { emitter, ctx } = fakeContext()
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  const session = { id: 'sub-1', parentSession: 'parent' }
  emitter.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'error' } } })
  return new Promise((resolve) => setImmediate(() => {
    assert.equal(events.length, 0)
    tracker.detach()
    resolve()
  }))
})

test('uses header.origin to distinguish subagents from side and rewind sessions', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { origin: 'side', parentSession: 'parent' } }), false)
  assert.equal(isSubagentSession({ header: { origin: 'rewind', parentSession: 'parent' } }), false)
  assert.equal(isSubagentSession({ header: { parentSession: 'parent' } }), false)
  // 旧版 DSH 没有 header.origin，仍按 parentSession 判断。
  assert.equal(isSubagentSession({ parentSession: 'parent' }), true)
})

test('notifies for side sessions while skipping header-marked subagents', async () => {
  const { emitter, ctx } = fakeContext()
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  const subagent = { id: 'sub-1', header: { origin: 'subagent', parentSession: 'parent' } }
  const side = { id: 'side-1', header: { origin: 'side', parentSession: 'parent' } }
  emitter.emit('session/event', subagent, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  emitter.emit('session/event', side, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events.map((event) => [event.type, event.sessionId]), [
    ['session.completed', 'side-1'],
  ])
  tracker.detach()
})

test('maps user-waiting events', () => {
  assert.deepEqual(
    mapUserWait({ type: 'tool/call', data: { name: 'ask_user_question' } }),
    { reason: 'question', toolName: 'ask_user_question' },
  )
  assert.deepEqual(
    mapUserWait({ type: 'tool/call', data: { name: 'exit_plan_mode' } }),
    { reason: 'plan', toolName: 'exit_plan_mode' },
  )
  assert.deepEqual(
    mapUserWait({ type: 'tool/ptc-dispatch-start', data: { name: 'ask_user_question' } }),
    { reason: 'question', toolName: 'ask_user_question' },
  )
  assert.equal(mapUserWait({ type: 'tool/call', data: { name: 'bash' } }), null)
  assert.deepEqual(
    mapUserWait({ type: 'approval/asked', data: { toolName: 'bash' } }, 'ask'),
    { reason: 'approval', toolName: 'bash' },
  )
  assert.equal(mapUserWait({ type: 'approval/asked', data: { toolName: 'bash' } }, 'never'), null)
})

test('appends waiting events for questions, plans and approvals', async () => {
  const { emitter, ctx } = fakeContext()
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  const session = { id: 'session-1' }
  emitter.emit('session/event', session, { type: 'tool/call', data: { name: 'ask_user_question' } })
  emitter.emit('session/event', session, { type: 'tool/call', data: { name: 'exit_plan_mode' } })
  emitter.emit('session/event', session, { type: 'approval/asked', data: { id: 'a1', toolName: 'bash' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    events.map((event) => [event.type, event.reason, event.toolName]),
    [
      ['session.waiting', 'question', 'ask_user_question'],
      ['session.waiting', 'plan', 'exit_plan_mode'],
      ['session.waiting', 'approval', 'bash'],
    ],
  )
  tracker.detach()
})

test('skips approval waits rejected by a never policy', async () => {
  const { emitter, ctx } = fakeContext()
  ctx.get = () => ({ config: { policy: 'ask' }, overrideOf: () => 'never' })
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  emitter.emit('session/event', { id: 'session-1' }, {
    type: 'approval/asked',
    data: { id: 'a1', toolName: 'bash' },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(events.length, 0)
  tracker.detach()
})

test('does not emit waiting events for subagent sessions', async () => {
  const { emitter, ctx } = fakeContext()
  const events = []
  const tracker = new SessionTracker({
    ctx,
    state: { appendEvent: async (event) => events.push(event) },
    instance: { id: 'abc123def456', name: () => 'web · demo' },
  })
  tracker.attach()
  emitter.emit('session/event', { id: 'sub-1', parentSession: 'parent' }, {
    type: 'tool/call',
    data: { name: 'ask_user_question' },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(events.length, 0)
  tracker.detach()
})
