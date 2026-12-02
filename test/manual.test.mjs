import assert from 'node:assert/strict'
import test from 'node:test'
import {
  manualCommands,
  manualForInstance,
  normalizeManual,
  normalizeManualHost,
  normalizeManualPort,
} from '../src/manual.js'

test('normalizes manual hosts', () => {
  assert.equal(normalizeManualHost('HTTPS://Example.TS.net:8443/path'), 'example.ts.net')
  assert.equal(normalizeManualHost(' host.ts.net. '), 'host.ts.net')
  assert.equal(normalizeManualHost('bad host'), null)
  assert.equal(normalizeManualHost('https://'), null)
})

test('normalizes ports and drops invalid entries', () => {
  assert.equal(normalizeManualPort('8443'), 8443)
  assert.equal(normalizeManualPort(0), null)
  assert.equal(normalizeManualPort(70000), null)
  assert.equal(normalizeManualPort('x'), null)
})

test('keeps only valid per-instance ports', () => {
  const manual = normalizeManual({
    enabled: true,
    host: 'host.ts.net',
    helperHttpsPort: 443,
    instanceHttpsPorts: { aaa111: 8443, bad: 9000, bbb222: 0 },
  })
  assert.deepEqual(manual.instanceHttpsPorts, { aaa111: 8443 })
  assert.equal(manual.host, 'host.ts.net')
})

test('manual instance is ready only with distinct ports', () => {
  const manual = normalizeManual({
    enabled: true,
    host: 'host.ts.net',
    helperHttpsPort: 443,
    instanceHttpsPorts: { aaa111: 8443 },
  })
  assert.equal(manualForInstance(manual, 'aaa111').ready, true)
  const same = normalizeManual({ ...manual, instanceHttpsPorts: { aaa111: 443 } })
  assert.equal(manualForInstance(same, 'aaa111').ready, false)
})

test('renders both Serve commands', () => {
  const manual = normalizeManual({
    enabled: true,
    host: 'host.ts.net',
    helperHttpsPort: 10001,
    instanceHttpsPorts: { aaa111: 10000 },
  })
  const commands = manualCommands(manual, 'aaa111', 39765, 3081)
  assert.equal(commands.length, 2)
  assert.match(commands[0], /--https=10001 .*:39765/)
  assert.match(commands[1], /--https=10000 .*:3081/)
})
