import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyTailscaleError,
  EnvironmentService,
  normalizeDnsName,
  parseServeStatus,
  parseTailscaleStatus,
} from '../src/env.js'

test('parses a running tailscale status', () => {
  const parsed = parseTailscaleStatus(JSON.stringify({
    BackendState: 'Running',
    Version: '1.92.0',
    MagicDNSSuffix: 'tailnet.ts.net',
    Self: { DNSName: 'host.tailnet.ts.net.', Online: true, HostName: 'host' },
  }))
  assert.equal(parsed.running, true)
  assert.equal(parsed.dnsName, 'host.tailnet.ts.net')
  assert.equal(parsed.online, true)
  assert.equal(parsed.version, '1.92.0')
})

test('falls back to HostName + MagicDNS suffix', () => {
  const parsed = parseTailscaleStatus({
    BackendState: 'Running',
    MagicDNSSuffix: 'tailnet.ts.net',
    Self: { HostName: 'host', Online: true },
  })
  assert.equal(parsed.dnsName, 'host.tailnet.ts.net')
})

test('normalizes DNS names and rejects malformed JSON', () => {
  assert.equal(normalizeDnsName('Host.Example.'), 'host.example')
  assert.equal(parseTailscaleStatus('not json').running, false)
})

test('parses serve status into flat mappings', () => {
  const mappings = parseServeStatus(JSON.stringify({
    Web: {
      'host.tailnet.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:39765' } },
      },
      'host.tailnet.ts.net:8443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3080/' } },
      },
    },
  }))
  assert.equal(mappings.length, 2)
  assert.deepEqual(mappings.map((item) => item.targetPort).sort(), [3080, 39765])
  assert.equal(mappings.some((item) => item.port === 8443), true)
})

test('classifies common tailscale failures', () => {
  assert.equal(classifyTailscaleError('Serve is not enabled on your tailnet'), 'tailscale-https-disabled')
  assert.equal(classifyTailscaleError('permission denied: access denied'), 'tailscale-permission')
  assert.equal(classifyTailscaleError('Tailscale is stopped'), 'tailscale-not-running')
  assert.equal(classifyTailscaleError('listen tcp :443: address already in use'), 'serve-port-in-use')
})


test('uses a configured tailscale binary before PATH discovery', () => {
  const service = new EnvironmentService({
    tailscaleBin: '"C:\\Custom\\Tailscale\\tailscale.exe"',
    platform: 'win32',
    env: { PATH: 'C:\\Windows' },
    exists: () => false,
  })
  assert.equal(service.bin, 'C:\\Custom\\Tailscale\\tailscale.exe')
})

test('falls back to DSH_MOBILE_TAILSCALE_BIN when configured path is blank', () => {
  const service = new EnvironmentService({
    tailscaleBin: '   ',
    platform: 'win32',
    env: { PATH: '', DSH_MOBILE_TAILSCALE_BIN: 'C:\\Env\\tailscale.exe' },
    exists: () => true,
  })
  assert.equal(service.bin, 'C:\\Env\\tailscale.exe')
})


test('setTailscaleBin updates and clears through the fallback', () => {
  const service = new EnvironmentService({
    tailscaleBin: 'C:\\Initial\\tailscale.exe',
    fallbackBin: 'C:\\Fallback\\tailscale.exe',
    platform: 'win32',
    env: { PATH: '' },
    exists: () => false,
  })
  assert.equal(service.bin, 'C:\\Initial\\tailscale.exe')
  service.setTailscaleBin('C:\\New\\tailscale.exe')
  assert.equal(service.bin, 'C:\\New\\tailscale.exe')
  service.setTailscaleBin('')
  assert.equal(service.bin, 'C:\\Fallback\\tailscale.exe')
})
