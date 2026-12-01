import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildLaunchCommand,
  buildTokenUrl,
  extractToken,
  httpsOrigin,
  permanentUrl,
  trustedHostCovers,
} from '../src/links.js'

test('moves the launch token onto the tailnet origin', () => {
  const url = buildTokenUrl('http://127.0.0.1:3080/?token=abc_DEF-123', 'https://host.tailnet.ts.net:8443')
  assert.equal(url, 'https://host.tailnet.ts.net:8443/?token=abc_DEF-123')
})

test('extractToken rejects a URL without a token', () => {
  assert.throws(() => extractToken('http://127.0.0.1:3080/'), /no token/)
})

test('httpsOrigin omits the default port', () => {
  assert.equal(httpsOrigin('HOST.tailnet.ts.net.', 443), 'https://host.tailnet.ts.net')
  assert.equal(httpsOrigin('host.tailnet.ts.net', 8443), 'https://host.tailnet.ts.net:8443')
  assert.throws(() => httpsOrigin('', 443))
})

test('permanent links carry the secret and optional instance', () => {
  const secret = 'a'.repeat(43)
  assert.equal(permanentUrl('https://host.ts.net', secret), `https://host.ts.net/p/${secret}/`)
  assert.equal(permanentUrl('https://host.ts.net', secret, 'abc123'), `https://host.ts.net/p/${secret}/i/abc123`)
  assert.throws(() => permanentUrl('https://host.ts.net', 'short'))
})

test('a port-less trusted-host entry covers every port', () => {
  assert.equal(trustedHostCovers(['host.tailnet.ts.net'], 'host.tailnet.ts.net', 8443), true)
  assert.equal(trustedHostCovers(['host.tailnet.ts.net:8443'], 'host.tailnet.ts.net', 8443), true)
  assert.equal(trustedHostCovers(['host.tailnet.ts.net:443'], 'host.tailnet.ts.net', 8443), false)
  assert.equal(trustedHostCovers([], 'host.tailnet.ts.net', 8443), false)
})

test('launch command adds one trusted-host flag and keeps other flags', () => {
  const command = buildLaunchCommand({
    profile: 'web',
    argv: ['node', '/opt/dsh/bin.js', 'web', '--port', '3080', '--trusted-host', 'old.example'],
    host: 'HOST.tailnet.ts.net.',
  })
  assert.equal(command, 'dsh --profile web --port 3080 --trusted-host host.tailnet.ts.net')
})
