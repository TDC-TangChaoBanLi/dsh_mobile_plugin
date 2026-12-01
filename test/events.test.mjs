import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { mapTurnEnd, SessionTracker } from '../src/events.js'

function fakeContext() {
  const emitter = new EventEmitter()
  return {
    emitter,
    ctx: {
      on(name, listener) {
        emitter.on(name, listener)
        return () => emitter.off(name, listener)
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
