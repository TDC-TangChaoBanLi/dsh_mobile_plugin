import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSecurityGuard,
  isLocalAdminRequest,
  isLoopbackAddress,
  isLoopbackHostname,
  normalizeGatewaySecurity,
} from '../src/security.js'

function guardWith(overrides = {}) {
  let clock = 1_000_000
  const events = []
  const guard = createSecurityGuard({
    security: overrides,
    now: () => clock,
    onEvent: (event) => events.push(event),
  })
  return {
    guard,
    events,
    advance: (ms) => { clock += ms },
    now: () => clock,
  }
}

test('normalizes hidden security settings and falls back on invalid values', () => {
  const defaults = normalizeGatewaySecurity({})
  assert.equal(defaults.maxFailedAttempts, 3)
  assert.equal(defaults.lockoutMs, 300000)
  assert.equal(defaults.maxRequestsPerSecond, 60)
  const custom = normalizeGatewaySecurity({
    maxFailedAttempts: 7,
    maxLockoutMs: 20000,
    lockoutMs: 5000,
    trustProxyHeader: 'CF-Connecting-IP',
  })
  assert.equal(custom.maxFailedAttempts, 7)
  assert.equal(custom.maxLockoutMs, 20000)
  assert.equal(custom.trustProxyHeader, 'cf-connecting-ip')
  assert.equal(normalizeGatewaySecurity({ maxFailedAttempts: 0 }).maxFailedAttempts, 3)
})

test('recognizes loopback hosts and addresses', () => {
  assert.equal(isLoopbackHostname('localhost'), true)
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('127.255.0.1'), true)
  assert.equal(isLoopbackHostname('127.999.0.1'), false)
  assert.equal(isLoopbackHostname('example.com'), false)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('192.0.2.1'), false)
})

test('allows local admin only from a direct loopback request', () => {
  assert.equal(isLocalAdminRequest({
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }), true)
  assert.equal(isLocalAdminRequest({
    headers: { host: 'localhost:3080' },
    socket: { remoteAddress: '::ffff:127.0.0.1' },
  }), true)
  assert.equal(isLocalAdminRequest({
    headers: { host: '127.0.0.1:3080', 'x-dsh-mobile-via-gateway': '1' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false)
  assert.equal(isLocalAdminRequest({
    headers: { host: 'dsh.example.com' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false)
  assert.equal(isLocalAdminRequest({
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '192.0.2.1' },
  }), false)
})

test('rate limits and opens a breaker on repeated rejection', () => {
  const { guard, advance, events } = guardWith({
    maxRequestsPerSecond: 1,
    requestBurst: 1,
    overloadWindowMs: 1000,
    overloadRejections: 2,
    breakerCooldownMs: 1000,
    maxBreakerCooldownMs: 4000,
  })
  assert.equal(guard.admit({}).ok, true)
  assert.equal(guard.admit({}).status, 429)
  assert.equal(guard.admit({}).status, 429)
  const rejected = guard.admit({})
  assert.equal(rejected.status, 503)
  assert.equal(rejected.reason, 'breaker')
  assert.equal(events.some((event) => event.type === 'security.overload'), true)
  advance(1001)
  assert.equal(guard.admit({}).ok, true)
})

test('limits concurrent requests', () => {
  const { guard } = guardWith({
    maxConcurrentRequests: 1,
    requestBurst: 10,
    maxRequestsPerSecond: 10,
    overloadRejections: 100,
  })
  assert.equal(guard.admit({}).ok, true)
  assert.equal(guard.admit({}).status, 503)
  guard.release()
  assert.equal(guard.admit({}).ok, true)
})

test('locks after failures, backs off, and clears on success', () => {
  const { guard, advance, events } = guardWith({
    maxFailedAttempts: 2,
    failureWindowMs: 1000,
    lockoutMs: 1000,
    maxLockoutMs: 4000,
  })
  assert.equal(guard.noteAuthFailure('global').lockedUntil, 0)
  const first = guard.noteAuthFailure('global')
  assert.ok(first.lockedUntil > 0)
  assert.equal(guard.lockRemaining('global'), 1000)
  assert.equal(events.some((event) => event.type === 'security.auth_attack'), true)
  advance(1001)
  assert.equal(guard.lockRemaining('global'), 0)
  guard.noteAuthFailure('global')
  const second = guard.noteAuthFailure('global')
  assert.equal(second.level, 2)
  assert.equal(second.lockedUntil - first.lockedUntil, 2001)
  guard.noteAuthSuccess('global')
  assert.equal(guard.lockRemaining('global'), 0)
})

test('recognizes scans and throttles repeated scan events', () => {
  const { guard, events } = guardWith({
    scanThreshold: 2,
    scanWindowMs: 10000,
  })
  guard.noteOutcome('notFound')
  guard.noteOutcome('hostRejected')
  assert.equal(events.filter((event) => event.type === 'security.scan').length, 1)
  guard.noteOutcome('malformed')
  guard.noteOutcome('malformed')
  assert.equal(events.filter((event) => event.type === 'security.scan').length, 1)
  const snapshot = guard.snapshot()
  assert.equal(snapshot.counters.notFound, 1)
  assert.equal(snapshot.counters.hostRejected, 1)
})

test('tracks SSE and authentication slots', () => {
  const { guard } = guardWith({ maxStreams: 1, maxAuthRequests: 1 })
  assert.equal(guard.acquireStream(), true)
  assert.equal(guard.acquireStream(), false)
  guard.releaseStream()
  assert.equal(guard.acquireStream(), true)
  assert.equal(guard.beginAuth(), true)
  assert.equal(guard.beginAuth(), false)
  guard.endAuth()
  assert.equal(guard.beginAuth(), true)
})
