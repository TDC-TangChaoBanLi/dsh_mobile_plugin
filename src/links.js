/**
 * URL construction for direct token links and helper permanent links.
 * DSH's process token is authority-independent: it is accepted at `GET /` for
 * any trusted Host, so we can move it from the loopback origin to the tailnet
 * origin without restarting DSH.
 */
import { INSTANCE_PATH_PREFIX } from './constants.js'
import { normalizeDnsName } from './env.js'

export function normalizeOrigin(value) {
  const url = new URL(String(value))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported origin protocol: ${url.protocol}`)
  }
  return url.origin
}

/**
 * 规范化带路径的对外基础地址，例如 https://host/dsh/p。
 * 只保留 scheme、authority 和干净路径，不接受查询、片段、用户信息和 ..。
 */
export function normalizeBaseUrl(value) {
  const url = new URL(String(value))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported base url protocol: ${url.protocol}`)
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('base url cannot carry credentials, query, or fragment')
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('base url cannot contain dot segments')
  }
  const suffix = segments.length ? `/${segments.join('/')}` : ''
  return `${url.origin}${suffix}`
}

/** Build `https://host` or `https://host:port`, omitting the default port. */
export function httpsOrigin(host, port) {
  const name = normalizeDnsName(host)
  if (!name) throw new Error('tailnet host is empty')
  const numeric = Number(port)
  if (!Number.isInteger(numeric) || numeric <= 0 || numeric > 65535) {
    throw new Error(`invalid https port: ${String(port)}`)
  }
  return numeric === 443 ? `https://${name}` : `https://${name}:${numeric}`
}

/** Read the `token` query parameter from a DSH startup URL. */
export function extractToken(authenticatedUrl) {
  const url = new URL(String(authenticatedUrl))
  const token = url.searchParams.get('token')
  if (!token) throw new Error('authenticated URL carries no token')
  return token
}

/** Move a DSH tokenized URL onto the public origin, optionally under /dsh/vN. */
export function buildTokenUrl(authenticatedUrl, publicOrigin, instancePath = null) {
  const token = extractToken(authenticatedUrl)
  const origin = normalizeOrigin(publicOrigin)
  if (instancePath === null) return `${origin}/?token=${encodeURIComponent(token)}`
  const path = String(instancePath)
  if (!/^v[1-9][0-9]{0,2}$/.test(path)) throw new Error(`invalid instance path: ${path}`)
  return `${origin}${INSTANCE_PATH_PREFIX}/${path}/?token=${encodeURIComponent(token)}`
}

/**
 * Machine-level permanent link. `helperBase` already contains the public path,
 * for example https://host/dsh/p.
 */
export function permanentUrl(helperBase, secret, instanceId) {
  const safeSecret = assertSecret(secret)
  const base = normalizeBaseUrl(helperBase)
  return instanceId
    ? `${base}/${safeSecret}/i/${encodeURIComponent(instanceId)}`
    : `${base}/${safeSecret}/`
}

export function assertSecret(secret) {
  const value = String(secret ?? '')
  if (!/^[A-Za-z0-9_-]{20,}$/.test(value)) throw new Error('invalid pairing secret')
  return value
}

export function helperOrigin(host, port) {
  return httpsOrigin(host, port)
}

/**
 * Whether DSH will accept the tailnet authority: a port-less entry matches any
 * port; an explicit entry must match this one.
 */
export function trustedHostCovers(trustedHosts, host, port) {
  const target = normalizeDnsName(host)
  if (!target) return false
  const list = Array.isArray(trustedHosts) ? trustedHosts : []
  return list.some((entry) => {
    const raw = String(entry ?? '').trim().toLowerCase()
    if (!raw) return false
    const withoutScheme = raw.replace(/^[a-z]+:\/\//, '')
    if (withoutScheme === target) return true
    return withoutScheme === `${target}:${Number(port)}`
  })
}

export function isTrustConfigured(webStartup, host, port) {
  if (!webStartup || !Array.isArray(webStartup.trustedHosts)) return null
  return trustedHostCovers(webStartup.trustedHosts, host, port)
}

/** Build the exact DSH launch command adding the required trust flag. */
export function buildLaunchCommand({ profile, argv, host }) {
  const args = Array.isArray(argv) ? argv.slice(2) : []
  const filtered = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--trusted-host') {
      index += 1
      continue
    }
    if (String(arg).startsWith('--trusted-host=')) continue
    if (arg === '--profile') {
      index += 1
      continue
    }
    if (String(arg).startsWith('--profile=')) continue
    // `dsh web` and `dsh --profile web` describe the same app; keep only one.
    if (index === 0 && profile && arg === profile) continue
    filtered.push(arg)
  }
  const profileFlag = profile ? `--profile ${shellQuote(profile)} ` : ''
  return `dsh ${profileFlag}${filtered.join(' ')} --trusted-host ${shellQuote(normalizeDnsName(host))}`.trim()
}

function shellQuote(value) {
  const text = String(value)
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(text)) return text
  return `'${text.replaceAll("'", "'\\''")}'`
}
