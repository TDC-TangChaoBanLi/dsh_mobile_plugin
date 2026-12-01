/**
 * Trust diagnostics and one-time profile persistence for the tailnet authority.
 *
 * DSH's Host/Origin fence reads `connection.trustedHosts` at activation. The
 * supported profile patch is `connection` + `trustedHosts`; writing it once
 * removes the need for `--trusted-host` on every `dsh web` start. The plugin
 * still accepts the CLI flag when a user prefers it.
 */
import { normalizeDnsName } from './env.js'

/**
 * Ask the live Connection service whether this authority passes the Host fence.
 * A 401 means the authority is trusted but unauthenticated; 403 means rejected.
 * @returns true/false, or null when the service cannot answer.
 */
export function liveTrustStatus(ctx, host, port) {
  const name = normalizeDnsName(host)
  if (!name || !Number.isInteger(Number(port))) return null
  try {
    const rejection = ctx.connection?.requestRejection?.({
      headers: {
        host: `${name}:${Number(port)}`,
        origin: `https://${name}:${Number(port)}`,
        'sec-fetch-site': 'same-origin',
      },
    })
    return rejection !== 403
  } catch {
    return null
  }
}

export function trustPatchSnippet(host) {
  const name = normalizeDnsName(host)
  return [
    '- id: connection',
    '  name: "@deepseek-ai/dsh-client-connection"',
    '  inject: [webStartup]',
    '  config:',
    '    trustedHosts:',
    `      - ${name}`,
  ].join('\n')
}

/**
 * Persist the tailnet host into the active profile's `connection` row through
 * the supported ConfigEditor. Editing an ordinary config field restarts the
 * Connection row; the browser reconnects automatically.
 */
export async function addTrustedHost(ctx, host) {
  const name = normalizeDnsName(host)
  if (!name) throw new Error('tailnet 域名为空，无法写入 trusted-host')
  const editor = ctx.get('configEditor')
  if (!editor) {
    throw new Error('当前 profile 不支持持久化配置；请手动把 connection.trustedHosts 写入 profile patch')
  }
  const entries = editor.entries()
  const entry = entries.find((item) => item.id === 'connection')
    ?? entries.find((item) => item.options?.name === '@deepseek-ai/dsh-client-connection')
  if (!entry) {
    throw new Error('找不到 connection 配置行；请手动把 trusted-host 写入 profile patch')
  }
  let added = false
  await editor.edit(entry, (current) => {
    const hosts = Array.isArray(current.trustedHosts) ? [...current.trustedHosts] : []
    if (!hosts.includes(name)) {
      hosts.push(name)
      added = true
    }
    return { ...current, trustedHosts: hosts }
  })
  return { ok: true, host: name, added, patch: trustPatchSnippet(name) }
}
