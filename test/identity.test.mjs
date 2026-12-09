import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeInstanceId,
  computeInstanceKey,
  recordKey,
} from '../src/instances.js'
import { assignInstancePaths } from '../src/routes.js'

test('instance identity is profile + web port, not launch cwd', () => {
  const a = computeInstanceId({ profile: 'web', port: 3090 })
  const b = computeInstanceId({ profile: 'web', port: 3090 })
  const otherPort = computeInstanceId({ profile: 'web', port: 3091 })
  const otherProfile = computeInstanceId({ profile: 'desktop', port: 3090 })
  assert.equal(a, b)
  assert.notEqual(a, otherPort)
  assert.notEqual(a, otherProfile)
  assert.equal(computeInstanceKey({ profile: 'web', port: 3090 }), 'web:3090')
})

test('recordKey falls back to legacy profile + port', () => {
  assert.equal(recordKey({ key: 'web:3090', profile: 'web', dshPort: 1 }), 'web:3090')
  assert.equal(recordKey({ profile: 'web', dshPort: 3090 }), 'web:3090')
  assert.equal(recordKey({ profile: 'web', dshPort: null }), null)
})

test('pinned instance owns v1 even when an unpinned record is older', () => {
  const result = assignInstancePaths([
    { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z' },
    { id: 'bbb222', startedAt: '2026-01-02T00:00:00Z' },
  ], { aaa111: 'v1', bbb222: 'v2' }, ['bbb222'])
  assert.deepEqual(result.paths, { bbb222: 'v1', aaa111: 'v2' })
  assert.equal(result.changed, true)
})

test('offline pinned instance keeps v1 reserved', () => {
  const result = assignInstancePaths([
    { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z' },
    { id: 'bbb222', startedAt: '2026-01-02T00:00:00Z' },
    { id: 'ccc333', startedAt: '2026-01-03T00:00:00Z' },
  ], {}, ['aaa111'])
  assert.equal(result.paths.aaa111, 'v1')
  assert.equal(result.paths.bbb222, 'v2')
  assert.equal(result.paths.ccc333, 'v3')
})

test('removed saved paths are reported as a change', () => {
  const result = assignInstancePaths([
    { id: 'aaa111', startedAt: '2026-01-01T00:00:00Z' },
  ], { aaa111: 'v1', gone: 'v2' })
  assert.deepEqual(result.paths, { aaa111: 'v1' })
  assert.equal(result.changed, true)
})
