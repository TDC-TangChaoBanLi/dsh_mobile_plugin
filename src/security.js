/**
 * 文件作用：网关安全防护的默认配置、限流/锁定/熔断状态机，以及本机管理员判断。
 *
 * 本文件只做纯逻辑和请求头判断，不访问网络、不写文件；网关进程负责把事件写入
 * events.jsonl，插件 API 负责判断哪些操作只能在本机执行。这样同一套阈值和
 * 状态机可以被单元测试直接验证。
 */

/** 面向单用户私有服务的默认安全参数；这些值不提供页面编辑入口。 */
export const GATEWAY_SECURITY_DEFAULTS = Object.freeze({
  enabled: true,
  maxFailedAttempts: 3,
  failureWindowMs: 600000,
  lockoutMs: 300000,
  maxLockoutMs: 3600000,
  maxAuthRequests: 2,
  maxConnections: 64,
  maxConcurrentRequests: 32,
  maxRequestsPerSecond: 60,
  requestBurst: 180,
  maxStreams: 8,
  maxBodyBytes: 32 * 1024 * 1024,
  maxUrlBytes: 4096,
  overloadWindowMs: 10000,
  overloadRejections: 120,
  breakerCooldownMs: 60000,
  maxBreakerCooldownMs: 3600000,
  scanWindowMs: 10000,
  scanThreshold: 30,
  rateAlertWindowMs: 10000,
  rateAlertThreshold: 30,
  trustProxyHeader: null,
})

const PROXY_HEADERS = new Set(['cf-connecting-ip', 'x-forwarded-for'])
const COUNTED_OUTCOMES = new Set([
  'unauthenticated',
  'hostRejected',
  'notFound',
  'malformed',
  'methodRejected',
])
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * 规范化隐藏安全配置；非法值回退到默认值，避免手改配置把网关锁死。
 *
 * @param value 来自 config.json 的 settings.gateway.security。
 * @returns 完整的、带默认值的配置对象。
 */
export function normalizeGatewaySecurity(value) {
  const source = value && typeof value === 'object' ? value : {}
  const number = (key, min, max) => {
    const parsed = Number(source[key])
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) return GATEWAY_SECURITY_DEFAULTS[key]
    return Math.floor(parsed)
  }
  const normalized = {
    enabled: source.enabled !== false,
    maxFailedAttempts: number('maxFailedAttempts', 1, 1000),
    failureWindowMs: number('failureWindowMs', 1000, 24 * 60 * 60 * 1000),
    lockoutMs: number('lockoutMs', 1000, 24 * 60 * 60 * 1000),
    maxLockoutMs: number('maxLockoutMs', 1000, 7 * 24 * 60 * 60 * 1000),
    maxAuthRequests: number('maxAuthRequests', 1, 128),
    maxConnections: number('maxConnections', 1, 8192),
    maxConcurrentRequests: number('maxConcurrentRequests', 1, 4096),
    maxRequestsPerSecond: number('maxRequestsPerSecond', 1, 100000),
    requestBurst: number('requestBurst', 1, 1000000),
    maxStreams: number('maxStreams', 1, 2048),
    maxBodyBytes: number('maxBodyBytes', 1024, 1024 * 1024 * 1024),
    maxUrlBytes: number('maxUrlBytes', 256, 1024 * 1024),
    overloadWindowMs: number('overloadWindowMs', 1000, 60 * 60 * 1000),
    overloadRejections: number('overloadRejections', 1, 10000000),
    breakerCooldownMs: number('breakerCooldownMs', 1000, 24 * 60 * 60 * 1000),
    maxBreakerCooldownMs: number('maxBreakerCooldownMs', 1000, 7 * 24 * 60 * 60 * 1000),
    scanWindowMs: number('scanWindowMs', 1000, 60 * 60 * 1000),
    scanThreshold: number('scanThreshold', 1, 1000000),
    rateAlertWindowMs: number('rateAlertWindowMs', 1000, 60 * 60 * 1000),
    rateAlertThreshold: number('rateAlertThreshold', 1, 1000000),
    trustProxyHeader: PROXY_HEADERS.has(String(source.trustProxyHeader ?? '').toLowerCase())
      ? String(source.trustProxyHeader).toLowerCase()
      : null,
  }
  // 上限必须不小于首次时长，否则手改配置会让退避公式倒挂。
  normalized.maxLockoutMs = Math.max(normalized.lockoutMs, normalized.maxLockoutMs)
  normalized.maxBreakerCooldownMs = Math.max(normalized.breakerCooldownMs, normalized.maxBreakerCooldownMs)
  return normalized
}

/** 判断主机名是否是回环地址；支持 localhost、127/8 和 IPv6 回环。 */
export function isLoopbackHostname(hostname) {
  const value = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (value === 'localhost' || value === '::1' || value === '[::1]') return true
  if (!IPV4.test(value)) return false
  const parts = value.split('.').map(Number)
  return parts[0] === 127 && parts.every((part) => part >= 0 && part <= 255)
}

/** 判断套接字来源地址是否是回环地址；兼容 IPv4-mapped IPv6。 */
export function isLoopbackAddress(address) {
  let value = String(address ?? '').trim().toLowerCase()
  if (value.startsWith('::ffff:')) value = value.slice('::ffff:'.length)
  if (value === '::1') return true
  if (!IPV4.test(value)) return false
  const parts = value.split('.').map(Number)
  return parts[0] === 127 && parts.every((part) => part >= 0 && part <= 255)
}

/**
 * 从 Host 头里取出主机名；解析失败返回 null。
 *
 * @param authority 形如 `example.com:443` 或 `[::1]:3080`。
 */
export function hostnameFromAuthority(authority) {
  const text = String(authority ?? '').trim()
  if (!text || text.length > 1024) return null
  try {
    return new URL(`http://${text}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * 判断请求是否来自服务器本机：没有经过网关、Host 是回环地址、套接字来源也是回环地址。
 *
 * @param req Node HTTP 请求。
 * @returns 是否允许执行本机管理员操作。
 */
export function isLocalAdminRequest(req) {
  if (!req || typeof req !== 'object') return false
  const headers = req.headers && typeof req.headers === 'object' ? req.headers : {}
  if (String(headers['x-dsh-mobile-via-gateway'] ?? '') === '1') return false
  const hostname = hostnameFromAuthority(headers.host)
  if (!hostname || !isLoopbackHostname(hostname)) return false
  const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress
  return isLoopbackAddress(remote)
}

/**
 * 创建网关安全状态机。
 *
 * @param options.security 已规范化或待规范化的隐藏配置。
 * @param options.now 可注入的时钟，单元测试用。
 * @param options.onEvent 安全事件回调；网关用它写 events.jsonl。
 * @returns 供网关调用的状态机方法。
 */
export function createSecurityGuard(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null
  let config = normalizeGatewaySecurity(options.security)
  let activeRequests = 0
  let activeStreams = 0
  let authRequests = 0
  let tokens = config.requestBurst
  let lastRefillAt = now()
  let breakerOpenUntil = 0
  let breakerLevel = 0
  let rejections = []
  let rateRejections = []
  let scanTimes = []
  const failures = new Map()
  const lastEventAt = new Map()
  const totals = {
    authFailures: 0,
    rateLimited: 0,
    hostRejected: 0,
    notFound: 0,
    malformed: 0,
    methodRejected: 0,
    unauthenticated: 0,
    lockouts: 0,
    breakers: 0,
  }

  function refill(at) {
    const elapsed = Math.max(0, at - lastRefillAt) / 1000
    if (elapsed > 0) {
      tokens = Math.min(config.requestBurst, tokens + config.maxRequestsPerSecond * elapsed)
      lastRefillAt = at
    }
  }

  function entryFor(source) {
    let entry = failures.get(source)
    if (!entry) {
      entry = { times: [], level: 0, lockedUntil: 0, lastFailureAt: 0 }
      failures.set(source, entry)
    }
    return entry
  }

  function sourceKey(req) {
    if (!config.trustProxyHeader) return 'global'
    const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {}
    const raw = headers[config.trustProxyHeader]
    const text = Array.isArray(raw) ? raw[0] : raw
    const value = String(text ?? '').split(',')[0].trim().toLowerCase().slice(0, 64)
    if (!value || !/^[0-9a-f:.]+$/.test(value)) return 'unknown'
    return value
  }

  function emit(kind, detail) {
    if (!onEvent) return
    const at = now()
    const cooldown = kind === 'security.scan' ? 30 * 60 * 1000 : 10 * 60 * 1000
    const previous = lastEventAt.get(kind)
    if (previous !== undefined && at - previous < cooldown) return
    lastEventAt.set(kind, at)
    try {
      onEvent({ type: kind, detail, at: new Date(at).toISOString() })
    } catch {
      // 事件写失败不能影响请求处理；网关会在自己的日志里报告。
    }
  }

  function noteRejection(at) {
    rejections.push(at)
    const cutoff = at - config.overloadWindowMs
    while (rejections.length && rejections[0] < cutoff) rejections.shift()
    if (rejections.length < config.overloadRejections) return
    if (at < breakerOpenUntil) return
    breakerLevel += 1
    const cooldown = Math.min(
      config.breakerCooldownMs * 2 ** (breakerLevel - 1),
      config.maxBreakerCooldownMs,
    )
    breakerOpenUntil = at + cooldown
    rejections = []
    totals.breakers += 1
    emit('security.overload', {
      reason: 'breaker',
      until: new Date(breakerOpenUntil).toISOString(),
      level: breakerLevel,
      cooldownMs: cooldown,
    })
  }

  function noteRateRejection(at) {
    totals.rateLimited += 1
    rateRejections.push(at)
    const cutoff = at - config.rateAlertWindowMs
    while (rateRejections.length && rateRejections[0] < cutoff) rateRejections.shift()
    if (rateRejections.length < config.rateAlertThreshold) return
    rateRejections = []
    emit('security.rate_limited', {
      reason: 'rate',
      windowMs: config.rateAlertWindowMs,
      threshold: config.rateAlertThreshold,
    })
  }

  /**
   * 处理一次 HTTP 请求的入口检查。
   *
   * @param req Node HTTP 请求。
   * @param options.probe 是否是健康探针；探针不参与限速和熔断。
   * @returns 允许时返回 `{ ok: true }`，拒绝时返回状态码和 Retry-After。
   */
  function admit(req, options = {}) {
    const at = now()
    refill(at)
    if (!config.enabled) {
      activeRequests += 1
      return { ok: true }
    }
    if (options.probe) {
      if (activeRequests >= config.maxConcurrentRequests) {
        return { ok: false, status: 503, retryAfter: 1, reason: 'busy' }
      }
      activeRequests += 1
      return { ok: true }
    }
    if (breakerLevel > 0 && breakerOpenUntil > 0 && at - breakerOpenUntil > config.maxBreakerCooldownMs) {
      breakerLevel = 0
    }
    if (at < breakerOpenUntil) {
      return {
        ok: false,
        status: 503,
        retryAfter: Math.max(1, Math.ceil((breakerOpenUntil - at) / 1000)),
        reason: 'breaker',
      }
    }
    if (tokens < 1) {
      noteRateRejection(at)
      noteRejection(at)
      return { ok: false, status: 429, retryAfter: 1, reason: 'rate' }
    }
    if (activeRequests >= config.maxConcurrentRequests) {
      noteRejection(at)
      return { ok: false, status: 503, retryAfter: 1, reason: 'busy' }
    }
    tokens -= 1
    activeRequests += 1
    return { ok: true }
  }

  /** 请求结束时释放并发计数。 */
  function release() {
    activeRequests = Math.max(0, activeRequests - 1)
  }

  /** 申请一个 SSE/WebSocket 名额。 */
  function acquireStream() {
    if (!config.enabled) {
      activeStreams += 1
      return true
    }
    if (activeStreams >= config.maxStreams) return false
    activeStreams += 1
    return true
  }

  /** 释放一个 SSE/WebSocket 名额。 */
  function releaseStream() {
    activeStreams = Math.max(0, activeStreams - 1)
  }

  /** 申请一个密码校验名额；超出时直接拒绝，避免 scrypt 排队耗尽内存。 */
  function beginAuth() {
    if (!config.enabled) return true
    if (authRequests >= config.maxAuthRequests) return false
    authRequests += 1
    return true
  }

  /** 释放密码校验名额。 */
  function endAuth() {
    authRequests = Math.max(0, authRequests - 1)
  }

  /** 返回指定来源剩余的锁定毫秒数。 */
  function lockRemaining(source = 'global', at = now()) {
    if (!config.enabled) return 0
    const entry = failures.get(source)
    return entry && entry.lockedUntil > at ? entry.lockedUntil - at : 0
  }

  /**
   * 记录一次密码失败；达到阈值时设置锁定并返回锁定信息。
   *
   * @param source 来源标识；默认是全局。
   * @returns 当前锁定截止时间和级别。
   */
  function noteAuthFailure(source = 'global') {
    if (!config.enabled) return { lockedUntil: 0, level: 0, failures: 0 }
    const at = now()
    const entry = entryFor(source)
    if (entry.lockedUntil > at) {
      return { lockedUntil: entry.lockedUntil, level: entry.level, failures: 0 }
    }
    if (entry.lastFailureAt && at - entry.lastFailureAt > config.failureWindowMs * 10) {
      entry.level = 0
    }
    const cutoff = at - config.failureWindowMs
    entry.times = entry.times.filter((item) => item >= cutoff)
    entry.times.push(at)
    entry.lastFailureAt = at
    totals.authFailures += 1
    if (entry.times.length < config.maxFailedAttempts) {
      return { lockedUntil: 0, level: entry.level, failures: entry.times.length }
    }
    entry.level += 1
    const duration = Math.min(
      config.lockoutMs * 2 ** (entry.level - 1),
      config.maxLockoutMs,
    )
    entry.lockedUntil = at + duration
    entry.times = []
    totals.lockouts += 1
    emit('security.auth_attack', {
      reason: 'lockout',
      until: new Date(entry.lockedUntil).toISOString(),
      level: entry.level,
      failures: config.maxFailedAttempts,
      source: config.trustProxyHeader ? 'source' : 'global',
    })
    return { lockedUntil: entry.lockedUntil, level: entry.level, failures: config.maxFailedAttempts }
  }

  /** 认证成功后清除该来源的失败计数和锁定。 */
  function noteAuthSuccess(source = 'global') {
    failures.delete(source)
  }

  /**
   * 记录一个非认证的请求结果，用于识别扫描和无关请求。
   *
   * @param kind `unauthenticated`、`hostRejected`、`notFound`、`malformed` 或 `methodRejected`。
   */
  function noteOutcome(kind) {
    if (!config.enabled || !COUNTED_OUTCOMES.has(kind)) return
    const at = now()
    totals[kind] += 1
    scanTimes.push(at)
    const cutoff = at - config.scanWindowMs
    while (scanTimes.length && scanTimes[0] < cutoff) scanTimes.shift()
    if (scanTimes.length < config.scanThreshold) return
    scanTimes = []
    emit('security.scan', {
      reason: 'scan',
      windowMs: config.scanWindowMs,
      threshold: config.scanThreshold,
    })
  }

  /** 密码或配置变更后清除锁定和熔断，但保留累计计数用于审计。 */
  function reset() {
    failures.clear()
    rejections = []
    rateRejections = []
    scanTimes = []
    breakerOpenUntil = 0
    breakerLevel = 0
    tokens = config.requestBurst
    lastRefillAt = now()
  }

  /** 更新隐藏配置；运行中的计数保留。 */
  function configure(next) {
    config = normalizeGatewaySecurity(next)
    tokens = Math.min(tokens, config.requestBurst)
    if (!config.enabled) reset()
  }

  /** 返回给状态文件和设置页的快照；不包含凭据、IP 或密码。 */
  function snapshot() {
    const at = now()
    let lockedUntil = 0
    let lockedSources = 0
    let currentFailures = 0
    for (const entry of failures.values()) {
      currentFailures = Math.max(currentFailures, entry.times.length)
      if (entry.lockedUntil > at) {
        lockedSources += 1
        lockedUntil = Math.max(lockedUntil, entry.lockedUntil)
      }
    }
    return {
      enabled: config.enabled,
      at: new Date(at).toISOString(),
      activeRequests,
      activeStreams,
      authRequests,
      lockedUntil: lockedUntil ? new Date(lockedUntil).toISOString() : null,
      lockedSources,
      breakerOpenUntil: breakerOpenUntil > at ? new Date(breakerOpenUntil).toISOString() : null,
      breakerLevel,
      currentFailures,
      maxFailedAttempts: config.maxFailedAttempts,
      maxConcurrentRequests: config.maxConcurrentRequests,
      maxStreams: config.maxStreams,
      counters: { ...totals },
    }
  }

  function limits() {
    return {
      maxConnections: config.maxConnections,
      maxBodyBytes: config.maxBodyBytes,
      maxUrlBytes: config.maxUrlBytes,
      maxStreams: config.maxStreams,
    }
  }

  return {
    admit,
    release,
    acquireStream,
    releaseStream,
    beginAuth,
    endAuth,
    lockRemaining,
    noteAuthFailure,
    noteAuthSuccess,
    noteOutcome,
    reset,
    configure,
    snapshot,
    sourceKey,
    limits,
    get security() {
      return config
    },
  }
}
