import assert from 'node:assert/strict'
import { randomBytes, scryptSync } from 'node:crypto'
import test from 'node:test'
import { createPasswordRecord, normalizePasswordRecord, verifyPassword } from '../src/password.js'

test('requires a long enough password and rejects obvious weak values', async () => {
  await assert.rejects(() => createPasswordRecord('short'), /至少需要 12/)
  await assert.rejects(() => createPasswordRecord('aaaaaaaaaaaa'), /过于简单/)
  await assert.rejects(() => createPasswordRecord('password1234'), /过于简单/)
  await assert.rejects(() => createPasswordRecord('dsh', { username: 'dsh' }), /至少需要 12/)
  await assert.rejects(() => createPasswordRecord('dshdshdshdsh', { username: 'dshdshdshdsh' }), /不能和用户名相同/)
  const record = await createPasswordRecord('correct horse battery staple')
  assert.equal(record.iterations, 32768)
  assert.equal(JSON.stringify(record).includes('correct horse'), false)
})

test('verifies current and legacy password records', async () => {
  const current = await createPasswordRecord('a very strong password')
  assert.equal(await verifyPassword(current, 'a very strong password'), true)
  assert.equal(await verifyPassword(current, 'wrong password'), false)

  const salt = randomBytes(16).toString('base64url')
  const hash = scryptSync('legacy password', salt, 32, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  }).toString('base64url')
  const legacy = {
    salt,
    hash,
    iterations: 16384,
    keyLength: 32,
    configuredAt: '2025-01-01T00:00:00Z',
  }
  assert.equal(normalizePasswordRecord(legacy).iterations, 16384)
  assert.equal(await verifyPassword(legacy, 'legacy password'), true)
  assert.equal(await verifyPassword(legacy, 'wrong'), false)
})

test('rejects malformed password records', async () => {
  assert.equal(normalizePasswordRecord({}), null)
  assert.equal(await verifyPassword({}, 'anything'), false)
})
