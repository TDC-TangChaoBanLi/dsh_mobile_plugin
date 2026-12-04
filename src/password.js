/**
 * 文件作用：网关 Basic Auth 的密码哈希与校验。
 *
 * 使用 Node 内置的 scrypt，不依赖 bcrypt 或 Caddy。密码只在设置/重置时
 * 计算一次；网关校验时按请求失败次数缓存，避免每个静态资源都重新计算。
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

const DEFAULT_ITERATIONS = 16384
const KEY_LENGTH = 32
const SALT_BYTES = 16

/** 生成可保存的密码记录；记录里没有明文密码。 */
export function createPasswordRecord(password) {
  const text = String(password ?? '')
  if (text.length < 8) throw new Error('网关密码至少需要 8 个字符')
  const salt = randomBytes(SALT_BYTES).toString('base64url')
  const hash = scryptSync(text, salt, KEY_LENGTH, { N: DEFAULT_ITERATIONS, r: 8, p: 1 }).toString('base64url')
  return {
    salt,
    hash,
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
export function verifyPassword(record, password) {
  return new Promise((resolve) => {
    const normalized = normalizePasswordRecord(record)
    if (!normalized) return resolve(false)
    const expected = Buffer.from(normalized.hash, 'base64url')
    scrypt(String(password ?? ''), normalized.salt, normalized.keyLength, {
      N: normalized.iterations,
      r: 8,
      p: 1,
    }, (error, derived) => {
      if (error) return resolve(false)
      const actual = Buffer.from(derived)
      resolve(actual.length === expected.length && timingSafeEqual(actual, expected))
    })
  })
}
