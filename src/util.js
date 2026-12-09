/**
 * Shared small utilities: atomic JSON, locking, redaction, ids, and file reads.
 * No third-party dependencies.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

export const nowIso = () => new Date().toISOString()

export function randomId() {
  return randomUUID()
}

export function randomSecret() {
  return randomBytes(32).toString('base64url')
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export async function ensureDir(path, mode = 0o700) {
  await fs.mkdir(path, { recursive: true, mode })
  try {
    await fs.chmod(path, mode)
  } catch {
    // Non-POSIX filesystems may reject chmod; the directory still exists.
  }
}

export async function readJson(path, fallback = undefined) {
  try {
    const text = await fs.readFile(path, 'utf8')
    return JSON.parse(text)
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJsonAtomic(path, value) {
  await ensureDir(dirname(path), 0o700)
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  const text = `${JSON.stringify(value, null, 2)}\n`
  await fs.writeFile(temporary, text, { mode: 0o600 })
  await fs.rename(temporary, path)
  try {
    await fs.chmod(path, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

export async function appendJsonLine(path, value) {
  await ensureDir(dirname(path), 0o700)
  const line = `${JSON.stringify(value)}\n`
  await fs.appendFile(path, line, { mode: 0o600 })
}

export async function readLines(path, maxBytes = 2 * 1024 * 1024) {
  try {
    const handle = await fs.open(path, 'r')
    try {
      const stat = await handle.stat()
      const length = Math.min(stat.size, maxBytes)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, Math.max(0, stat.size - length))
      return buffer.toString('utf8').split('\n').filter(Boolean)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
}

export async function readTail(path, maxBytes) {
  return (await readLines(path, maxBytes)).slice(-200)
}

/**
 * Portable exclusive lock. A lock older than `staleMs` is broken, which covers
 * a crashed DSH instance without leaving the machine permanently locked.
 */
export async function withFileLock(lockPath, staleMs, fn) {
  const started = Date.now()
  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${process.pid}\n${Date.now()}\n`)
      await handle.close()
      try {
        return await fn()
      } finally {
        await fs.rm(lockPath, { force: true })
      }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      let stale = false
      try {
        const stat = await fs.stat(lockPath)
        stale = Date.now() - stat.mtimeMs > staleMs
      } catch {
        continue
      }
      if (stale) {
        await fs.rm(lockPath, { force: true })
        continue
      }
      if (Date.now() - started > staleMs) {
        throw new Error(`timed out waiting for lock ${lockPath}`)
      }
      await sleep(50)
    }
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Remove pairing secrets and launch tokens from any text before logging. */
export function redactSecrets(text) {
  return String(text)
    .replace(/\/dsh\/p\/[A-Za-z0-9_-]{20,}\//g, '/dsh/p/***/')
    .replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(Authorization:\s*Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***')
    .replace(/(X-DSH-Mobile-Secret:\s*)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/("secret"\s*:\s*")[^"]+(")/g, '$1***$2')
    .replace(/("password"\s*:\s*")[^"]+(")/g, '$1***$2')
}

export function truncate(text, limit = 500) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

export function resolveStateDir(home, override) {
  if (override && override.trim() !== '') return override
  return join(home, '.dsh-mobile-remote')
}
