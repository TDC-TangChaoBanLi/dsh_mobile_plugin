/**
 * 文件作用：网关 Basic Auth 的密码哈希与校验。
 *
 * 使用 Node 内置的 scrypt，不依赖 bcrypt 或外部反向代理。密码只在设置/重置时
 * 计算一次；网关校验成功后按请求头缓存，避免每个静态资源都重新计算。
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const DEFAULT_ITERATIONS = 32768
const KEY_LENGTH = 32
const SALT_BYTES = 16
const MIN_PASSWORD_LENGTH = 12
const MAX_PASSWORD_LENGTH = 256

const WEAK_PASSWORDS = new Set([
  '123456789012',
  'password1234',
  'qwertyuiop12',
  '111111111111',
  '000000000000',
])

/**
 * 生成可保存的密码记录；记录里没有明文密码。
 *
 * 使用异步 scrypt，避免在 DSH 主进程里同步计算阻塞事件循环。最低长度 12 个字符，
 * 并拒绝明显弱密码；已有旧记录仍按原记录参数校验。
 *
 * @param password 用户输入的新密码。
 * @param options.username 可选用户名，用于拒绝“密码等于用户名”。
 * @returns 可写入 gateway.json 的密码记录。
 */
export async function createPasswordRecord(password, options = {}) {
  const text = String(password ?? '')
  if (text.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`网关密码至少需要 ${MIN_PASSWORD_LENGTH} 个字符`)
  }
  if (text.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`网关密码不能超过 ${MAX_PASSWORD_LENGTH} 个字符`)
  }
  if (WEAK_PASSWORDS.has(text.toLowerCase()) || /^(.)\1+$/.test(text)) {
    throw new Error('网关密码过于简单，请使用更长的随机密码')
  }
  if (options.username && text.toLowerCase() === String(options.username).toLowerCase()) {
    throw new Error('网关密码不能和用户名相同')
  }
  const salt = randomBytes(SALT_BYTES).toString('base64url')
  const hash = await derive(text, salt, DEFAULT_ITERATIONS, KEY_LENGTH)
  return {
    salt,
    hash: hash.toString('base64url'),
    iterations: DEFAULT_ITERATIONS,
    keyLength: KEY_LENGTH,
    configuredAt: new Date().toISOString(),
  }
}

/** 规范化磁盘上的密码记录；字段不完整时返回 null。 */
export function normalizePasswordRecord(value) {
  const source = value && typeof value === 'object' ? value : {}
  const salt = String(source.salt ?? '')
  const hash = String(source.hash ?? '')
  const iterations = Number(source.iterations ?? DEFAULT_ITERATIONS)
  const keyLength = Number(source.keyLength ?? KEY_LENGTH)
  if (!/^[A-Za-z0-9_-]{16,}$/.test(salt)) return null
  if (!/^[A-Za-z0-9_-]{20,}$/.test(hash)) return null
  if (!Number.isInteger(iterations) || iterations < 1024 || iterations > 1_048_576) return null
  if (!Number.isInteger(keyLength) || keyLength < 16 || keyLength > 128) return null
  return {
    salt,
    hash,
    iterations,
    keyLength,
    configuredAt: typeof source.configuredAt === 'string' ? source.configuredAt : null,
  }
}

/** 异步校验密码；返回 true/false，不抛异常。 */
export async function verifyPassword(record, password) {
  const normalized = normalizePasswordRecord(record)
  if (!normalized) return false
  const expected = Buffer.from(normalized.hash, 'base64url')
  try {
    const actual = await derive(String(password ?? ''), normalized.salt, normalized.iterations, normalized.keyLength)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/** 把 scrypt 回调包装成 Promise；失败时抛出，由调用方决定如何呈现。 */
function derive(password, salt, iterations, keyLength) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { N: iterations, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, derived) => {
      if (error) reject(error)
      else resolve(derived)
    })
  })
}
