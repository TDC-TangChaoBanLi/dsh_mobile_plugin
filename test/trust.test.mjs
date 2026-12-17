import assert from 'node:assert/strict'
import test from 'node:test'
import { addTrustedHost, liveTrustStatus, trustPatchSnippet } from '../src/trust.js'

test('live trust treats 403 as untrusted and 401 as trusted-but-unauthenticated', () => {
  const make = (rejection) => ({
    connection: { requestRejection: () => rejection },
  })
  assert.equal(liveTrustStatus(make(undefined), 'host.ts.net', 8443), true)
  assert.equal(liveTrustStatus(make(401), 'host.ts.net', 8443), true)
  assert.equal(liveTrustStatus(make(403), 'host.ts.net', 8443), false)
  assert.equal(liveTrustStatus(make(undefined), '', 8443), null)
})

test('newer DSH checks trust through webserver/authorize', () => {
  const make = (admission) => {
    const webServer = { port: 3080 }
    return {
      webServer,
      connection: {},
      bail(thisArg, name, request, policy) {
        assert.equal(thisArg, webServer)
        assert.equal(name, 'webserver/authorize')
        assert.equal(policy, 'anonymous')
        assert.equal(request.headers.host, 'host.ts.net:8443')
        assert.equal(request.headers.origin, 'https://host.ts.net:8443')
        assert.equal(request.url.href, 'https://host.ts.net:8443/')
        return admission
      },
    }
  }
  assert.equal(liveTrustStatus(make({ kind: 'allow' }), 'host.ts.net', 8443), true)
  assert.equal(liveTrustStatus(make({ kind: 'deny', status: 403 }), 'host.ts.net', 8443), false)
  assert.equal(liveTrustStatus({ connection: {}, webServer: {} }, 'host.ts.net', 8443), null)
})

test('patch snippet is a valid connection override', () => {
  const snippet = trustPatchSnippet('HOST.ts.net.')
  assert.match(snippet, /- id: connection/)
  assert.match(snippet, /trustedHosts:/)
  assert.match(snippet, /- host\.ts\.net/)
})

test('addTrustedHost edits the connection row through ConfigEditor', async () => {
  const entry = { id: 'connection', options: { name: '@deepseek-ai/dsh-client-connection' } }
  const calls = []
  let hosts = ['other.ts.net']
  const editor = {
    entries: () => [entry],
    async edit(target, change) {
      calls.push(target.id)
      const next = change({ trustedHosts: hosts })
      hosts = next.trustedHosts
    },
  }
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined) }
  const result = await addTrustedHost(ctx, 'host.ts.net')
  assert.equal(result.added, true)
  assert.deepEqual(hosts, ['other.ts.net', 'host.ts.net'])
  assert.deepEqual(calls, ['connection'])
})
