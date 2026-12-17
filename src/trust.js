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
 * DSH 0.3 之前使用 connection.requestRejection；0.3 起改为触发
 * webserver/authorize 事件并传入 anonymous 策略，只判断 Host 是否被信任。
 * @param {object} ctx Cordis 上下文，需要 connection 服务。
 * @param {string} host 要检查的 tailnet 域名。
 * @param {number} port 要检查的 HTTPS 端口。
 * @returns {boolean | null} 通过为 true，被拒绝为 false，无法判断时为 null。
 */
export function liveTrustStatus(ctx, host, port) {
  const name = normalizeDnsName(host)
  const numericPort = Number(port)
  if (!name || !Number.isInteger(numericPort)) return null
  const headers = {
    host: `${name}:${numericPort}`,
    origin: `https://${name}:${numericPort}`,
    'sec-fetch-site': 'same-origin',
  }
  try {
    if (typeof ctx.connection?.requestRejection === 'function') {
      return ctx.connection.requestRejection({ headers }) !== 403
    }
    if (typeof ctx.bail === 'function' && ctx.webServer) {
      const admission = ctx.bail(ctx.webServer, 'webserver/authorize', {
        headers,
        method: 'GET',
        url: new URL(`https://${name}:${numericPort}/`),
        transport: 'http',
      }, 'anonymous')
      return admission?.kind === 'allow'
    }
    return null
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
