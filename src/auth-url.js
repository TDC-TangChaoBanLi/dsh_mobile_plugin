/**
 * 文件作用：屏蔽不同 DSH 版本在获取带登录令牌访问地址上的接口差异。
 *
 * 较早的 DSH 在 connection 服务上提供 authenticatedUrl 方法；较新的 DSH
 * 移除了该方法，改由 Token 认证组件监听 webserver/entry-url 事件贡献入口地址。
 */

/**
 * 向 webserver/entry-url 事件收集入口地址，并挑出带登录令牌的那个地址。
 * @param {object} ctx Cordis 上下文，需要 webServer 服务和 emit 方法。
 * @param {string} baseUrl 不带凭证的基地址，用于让各认证组件生成入口。
 * @returns {string | null} 匹配基地址且恰好带一个 token 查询参数的地址；找不到时为 null。
 * @throws {Error} 事件监听器同步抛出错误时抛出带说明的错误。
 */
function collectTokenEntry(ctx, baseUrl) {
  const webServer = ctx?.webServer ?? ctx?.get?.('webServer')
  if (!webServer || typeof ctx?.emit !== 'function') return null
  const entries = []
  try {
    ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries)
  } catch (error) {
    throw new Error(`读取 DSH 登录入口失败：${String(error?.message ?? error)}`)
  }
  const expected = new URL(baseUrl)
  const entry = entries.find((candidate) => {
    if (!candidate || typeof candidate.url !== 'string') return false
    let url
    try {
      url = new URL(candidate.url)
    } catch {
      return false
    }
    return url.origin === expected.origin
      && url.pathname === expected.pathname
      && url.searchParams.getAll('token').length === 1
      && Boolean(url.searchParams.get('token'))
  })
  return entry?.url ?? null
}

/**
 * 取得当前 DSH 进程带启动令牌的访问地址。
 * 优先使用旧版 connection.authenticatedUrl，当前 DSH 没有该方法时改用入口事件。
 * @param {object} ctx Cordis 上下文，需要 webServer 与 connection 服务。
 * @param {string} baseUrl 不带凭证的本机基地址，例如 http://127.0.0.1:3080/。
 * @returns {string} 带 token 查询参数的完整地址。
 * @throws {Error} 两种 DSH 接口都不可用或没有提供令牌地址时抛出。
 */
export function resolveAuthenticatedUrl(ctx, baseUrl) {
  const legacy = ctx?.connection?.authenticatedUrl
  if (typeof legacy === 'function') return legacy.call(ctx.connection, baseUrl)
  const entry = collectTokenEntry(ctx, baseUrl)
  if (!entry) {
    throw new Error('当前 DSH 没有提供带登录令牌的入口地址，请确认默认的 Token 登录组件已启用')
  }
  return entry
}
