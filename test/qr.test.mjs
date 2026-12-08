import assert from 'node:assert/strict'
import test from 'node:test'
import { makeQr, clearQrCache } from '../src/qr.js'

test('produces a self-contained SVG data URI', () => {
  clearQrCache()
  const qr = makeQr('https://host.tailnet.ts.net/dsh/p/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/', { cellSize: 4 })
  assert.ok(qr.moduleCount > 0)
  assert.ok(qr.dataUri.startsWith('data:image/svg+xml;base64,'))
  const svg = Buffer.from(qr.dataUri.split(',')[1], 'base64').toString('utf8')
  assert.match(svg, /^<svg/)
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
})

test('is deterministic for the same content', () => {
  clearQrCache()
  const first = makeQr('https://example.test/dsh/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/')
  const second = makeQr('https://example.test/dsh/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/')
  assert.equal(first.dataUri, second.dataUri)
})

test('rejects empty content', () => {
  assert.throws(() => makeQr(''))
})
