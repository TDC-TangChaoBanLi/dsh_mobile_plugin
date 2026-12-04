/**
 * Runtime environment detection: platform shape, WSL/container markers, and
 * Tailscale CLI discovery. All external commands go through an injectable
 * runner so tests can use fixtures instead of a real tailnet.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { homedir, platform as osPlatform } from 'node:os'
import { delimiter, join } from 'node:path'

const COMMON_TAILSCALE_PATHS = {
  linux: ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale'],
  darwin: [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
  ],
  win32: [
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
  ],
}

/** Run one command and resolve its outcome instead of rejecting. */
export function runCommand(command, args = [], options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: options.timeout ?? 15000,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      windowsHide: true,
      env: options.env ?? process.env,
    }, (error, stdout, stderr) => {
      resolve({
        ok: error === null,
        code: error === null ? 0 : (typeof error.code === 'number' ? error.code : -1),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: error === null ? null : String(error.message ?? error),
      })
    })
  })
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Normalize a configured executable path; Windows configs often quote paths. */
function configuredBin(value) {
  const text = String(value ?? '').trim().replace(/^"(.*)"$/, '$1')
  return text || null
}

/** Find `tailscale` in the environment override, PATH, or known install paths. */
export function findTailscale(env = process.env, platform = osPlatform(), exists = existsSync) {
  if (env.DSH_MOBILE_TAILSCALE_BIN) {
    const explicit = env.DSH_MOBILE_TAILSCALE_BIN
    return executable(explicit) || exists(explicit) ? explicit : null
  }
  const names = platform === 'win32' ? ['tailscale.exe'] : ['tailscale']
  const pathEntries = String(env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const entry of pathEntries) {
    for (const name of names) {
      const candidate = join(entry, name)
      if (executable(candidate)) return candidate
    }
  }
  for (const candidate of COMMON_TAILSCALE_PATHS[platform] ?? []) {
    if (executable(candidate)) return candidate
  }
  return null
}

export function detectContainer({ exists = existsSync, read = readText } = {}) {
  if (exists('/.dockerenv') || exists('/run/.containerenv')) return true
  const cgroup = read('/proc/self/cgroup')
  if (cgroup && /(?:docker|containerd|kubepods|libpod|lxc)/i.test(cgroup)) return true
  return Boolean(process.env.container)
}

export function detectWsl({ read = readText, platform = osPlatform() } = {}) {
  if (platform !== 'linux') return false
  const release = `${read('/proc/sys/kernel/osrelease') ?? ''} ${read('/proc/version') ?? ''}`
  return /microsoft|wsl/i.test(release)
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Strip the trailing dot Tailscale places on DNS names. */
export function normalizeDnsName(value) {
  return String(value ?? '').replace(/\.$/, '').toLowerCase()
}

export function parseTailscaleStatus(raw) {
  let parsed
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return { running: false, error: 'invalid-json' }
  }
  if (!parsed || typeof parsed !== 'object') return { running: false, error: 'invalid-json' }
  const self = parsed.Self ?? {}
  const dnsName = normalizeDnsName(self.DNSName)
  const fallback = normalizeDnsName(
    self.HostName && parsed.MagicDNSSuffix ? `${self.HostName}.${parsed.MagicDNSSuffix}` : '',
  )
  return {
    running: parsed.BackendState === 'Running',
    backendState: String(parsed.BackendState ?? 'Unknown'),
    dnsName: dnsName || fallback || null,
    online: self.Online === true,
    version: String(parsed.Version ?? ''),
  }
}

/**
 * Parse `tailscale serve status --json` into flat mappings.
 * Shape: {"Web":{"host.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3080"}}}}}
 */
export function parseServeStatus(raw) {
  let parsed
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return []
  }
  const web = parsed && typeof parsed === 'object' ? parsed.Web : undefined
  if (!web || typeof web !== 'object') return []
  const allowFunnel = parsed && typeof parsed === 'object' && parsed.AllowFunnel && typeof parsed.AllowFunnel === 'object'
    ? parsed.AllowFunnel
    : {}
  const mappings = []
  for (const [hostPort, server] of Object.entries(web)) {
    const at = hostPort.lastIndexOf(':')
    if (at <= 0) continue
    const host = hostPort.slice(0, at)
    const port = Number(hostPort.slice(at + 1))
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
    const handlers = server && typeof server === 'object' ? server.Handlers : undefined
    if (!handlers || typeof handlers !== 'object') continue
    for (const [mount, handler] of Object.entries(handlers)) {
      const proxy = handler && typeof handler === 'object' ? String(handler.Proxy ?? '') : ''
      const match = proxy.match(/(?:^|\/\/)(?:\[[^\]]+\]|[^/:]+):(\d{1,5})(?:\/|$)/)
      mappings.push({
        host,
        port,
        hostPort,
        mount,
        proxy,
        targetPort: match ? Number(match[1]) : null,
        funnel: allowFunnel[hostPort] === true,
      })
    }
  }
  return mappings
}

export function classifyTailscaleError(text) {
  const lower = String(text ?? '').toLowerCase()
  if (/not logged in|needslogin|login required|logged out/.test(lower)) return 'tailscale-login-required'
  if (/permission denied|access denied|operation not permitted|must be root|operator/.test(lower)) return 'tailscale-permission'
  if (/funnel.*(not enabled|disabled|node attribute|not allowed)|node attribute.*funnel/.test(lower)) return 'funnel-not-enabled'
  if (/funnel.*(443|8443|10000)|port.*not allowed.*funnel/.test(lower)) return 'funnel-port-not-allowed'
  if (/funnel.*(approval|confirm|visit|open.*url|login server)/.test(lower)) return 'funnel-approval-required'
  if (/https.*not enabled|serve.*not enabled|not enabled on your tailnet|enable https|https cert|tls cert|magicdns/.test(lower)) return 'tailscale-https-disabled'
  if (/address already in use|port.*in use|already serving|listener.*exists/.test(lower)) return 'serve-port-in-use'
  if (/tailscale is stopped|not running|backend.*stopped/.test(lower)) return 'tailscale-not-running'
  return 'tailscale-command-failed'
}

/**
 * Detects the host shape and Tailscale state. `refresh()` is cached by the
 * caller; it performs at most two short CLI calls.
 */
export class EnvironmentService {
  constructor(options = {}) {
    this.env = options.env ?? process.env
    this.platform = options.platform ?? osPlatform()
    this.home = options.home ?? homedir()
    this.run = options.run ?? runCommand
    this.exists = options.exists ?? existsSync
    this.read = options.read ?? readText
    this.detect = options.detect ?? detectContainer
    this.cached = null
    this.cachedAt = 0
    this.ttlMs = options.ttlMs ?? 5000
    // A profile-level path is useful for Windows Desktop installs where
    // tailscale.exe is not on PATH and not in the standard Program Files
    // locations. The environment variable remains the fallback.
    this.fallbackBin = configuredBin(options.fallbackBin)
    this.bin = configuredBin(options.tailscaleBin)
      ?? this.fallbackBin
      ?? findTailscale(this.env, this.platform, this.exists)
  }

  /** Change the configured binary path and drop the cached detection. */
  setTailscaleBin(value) {
    this.bin = configuredBin(value)
      ?? this.fallbackBin
      ?? findTailscale(this.env, this.platform, this.exists)
    this.cached = null
  }

  async refresh({ force = false } = {}) {
    if (!force && this.cached && Date.now() - this.cachedAt < this.ttlMs) return this.cached
    const container = this.detect({ exists: this.exists, read: this.read })
    const wsl = detectWsl({ read: this.read, platform: this.platform })
    const reasons = []
    let tailscale = {
      installed: Boolean(this.bin),
      running: false,
      backendState: 'Unknown',
      dnsName: null,
      online: false,
      version: '',
      bin: this.bin,
      error: null,
      errorKind: null,
    }
    if (!this.bin) {
      reasons.push(container ? 'container-without-tailscale' : 'tailscale-missing')
    } else {
      const result = await this.run(this.bin, ['status', '--json'], { timeout: 8000 })
      if (!result.ok) {
        tailscale.error = result.stderr.trim() || result.error
        tailscale.errorKind = classifyTailscaleError(tailscale.error)
        reasons.push(tailscale.errorKind)
      } else {
        const parsed = parseTailscaleStatus(result.stdout)
        tailscale = { ...tailscale, ...parsed }
        if (!parsed.running) reasons.push('tailscale-not-running')
        else if (!parsed.dnsName) reasons.push('tailnet-dns-missing')
        else if (!parsed.online) reasons.push('tailscale-offline')
      }
    }
    if (container) reasons.push('container')
    if (wsl) reasons.push('wsl')
    const state = {
      platform: this.platform,
      home: this.home,
      wsl,
      container,
      tailscale,
      reasons: [...new Set(reasons)],
      degraded: !tailscale.installed || !tailscale.running || !tailscale.dnsName,
      checkedAt: new Date().toISOString(),
    }
    this.cached = state
    this.cachedAt = Date.now()
    return state
  }

  async serveStatus() {
    if (!this.bin) return { ok: false, mappings: [], error: 'tailscale-missing', errorKind: 'tailscale-missing' }
    const result = await this.run(this.bin, ['serve', 'status', '--json'], { timeout: 8000 })
    if (!result.ok) {
      return {
        ok: false,
        mappings: [],
        error: result.stderr.trim() || result.error,
        errorKind: classifyTailscaleError(result.stderr || result.error),
      }
    }
    try {
      return { ok: true, mappings: parseServeStatus(result.stdout), error: null, errorKind: null }
    } catch {
      return { ok: false, mappings: [], error: 'invalid-json', errorKind: 'invalid-json' }
    }
  }

  async addServe(httpsPort, targetPort) {
    if (!this.bin) return { ok: false, error: 'tailscale-missing', errorKind: 'tailscale-missing' }
    const result = await this.run(
      this.bin,
      ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${targetPort}`],
      { timeout: 20000 },
    )
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return result.ok
      ? { ok: true, error: null, errorKind: null, output }
      : { ok: false, error: output, errorKind: classifyTailscaleError(output), output }
  }

  async removeServe(httpsPort) {
    if (!this.bin) return { ok: false, error: 'tailscale-missing', errorKind: 'tailscale-missing' }
    const result = await this.run(this.bin, ['serve', `--https=${httpsPort}`, 'off'], { timeout: 15000 })
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return result.ok
      ? { ok: true, error: null, errorKind: null, output }
      : { ok: false, error: output, errorKind: classifyTailscaleError(output), output }
  }

  /** 写入一条 Funnel 规则；目标固定为本机网关。 */
  async addFunnel(httpsPort, targetPort) {
    if (!this.bin) return { ok: false, error: 'tailscale-missing', errorKind: 'tailscale-missing' }
    const result = await this.run(
      this.bin,
      ['funnel', '--bg', '--yes', `--https=${httpsPort}`, `http://127.0.0.1:${targetPort}`],
      { timeout: 30000 },
    )
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return result.ok
      ? { ok: true, error: null, errorKind: null, output }
      : { ok: false, error: output, errorKind: classifyTailscaleError(output), output }
  }

  /** 删除一条 Funnel 规则。 */
  async removeFunnel(httpsPort) {
    if (!this.bin) return { ok: false, error: 'tailscale-missing', errorKind: 'tailscale-missing' }
    const result = await this.run(
      this.bin,
      ['funnel', `--https=${httpsPort}`, 'off', '--yes'],
      { timeout: 15000 },
    )
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return result.ok
      ? { ok: true, error: null, errorKind: null, output }
      : { ok: false, error: output, errorKind: classifyTailscaleError(output), output }
  }
}
