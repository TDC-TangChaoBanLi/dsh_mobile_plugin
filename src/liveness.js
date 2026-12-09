/**
 * 进程与心跳存活判断。
 *
 * 实例是否在线不能只看“端口是否监听”：同一个 3090 端口可能被新的 DSH 复用，
 * 旧记录会因为端口仍开着而被误判为在线。这里同时校验心跳时间和 PID，Linux
 * 下还校验命令行确实是 DSH，而不是 helper/gateway。
 */
import { readFileSync } from 'node:fs'
import { sleep } from './util.js'

/** 默认心跳间隔，与 config.settings.heartbeatMs 的默认值一致。 */
export const DEFAULT_HEARTBEAT_MS = 10000

/** 心跳过期阈值；至少 35 秒，避免短暂事件循环阻塞造成误删。 */
export function staleAfterMs(heartbeatMs = DEFAULT_HEARTBEAT_MS) {
  const interval = Number.isInteger(heartbeatMs) && heartbeatMs > 0 ? heartbeatMs : DEFAULT_HEARTBEAT_MS
  return Math.max(interval * 3, 35000)
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Read a process command line, or null when /proc is unavailable. */
export function readCmdline(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return null
  }
}

function commandTokens(command) {
  if (!command) return []
  const byNull = String(command).split('\u0000').filter(Boolean)
  if (byNull.length > 1) return byNull
  return String(command).split(/\s+/).filter(Boolean)
}

/**
 * Whether a command line belongs to a DSH server.
 *
 * The installed CLI is usually `.../bin/dsh web ...`; helper and gateway live
 * under `.../dsh-mobile-remote/...` and must never be mistaken for a DSH
 * instance just because the directory name starts with "dsh".
 */
export function isDshCommand(command) {
  const text = String(command ?? '')
  if (!text) return false
  if (/dsh-mobile-remote|helper\.mjs|gateway\.mjs|--dump-config|--test\b/.test(text)) return false
  const tokens = commandTokens(text).slice(0, 2)
  return tokens.some((token) => {
    const normalized = token.replace(/\\/g, '/')
    return /(^|\/)(dsh|dsh\.js|dsh\.mjs)$/.test(normalized)
  })
}

/** Whether the PID is a DSH process; unknown command lines are treated as DSH. */
export function isDshProcess(pid) {
  if (process.platform !== 'linux') return true
  const command = readCmdline(pid)
  if (command === null) return true
  return isDshCommand(command)
}

/** Whether the PID is the legacy standalone helper. */
export function isHelperProcess(pid) {
  if (process.platform !== 'linux') return isProcessAlive(pid)
  const command = readCmdline(pid)
  if (!command) return false
  return command.includes('helper.mjs') && command.includes('dsh-mobile-remote')
}

/** Whether the PID is the current gateway process. */
export function isGatewayProcess(pid) {
  if (process.platform !== 'linux') return isProcessAlive(pid)
  const command = readCmdline(pid)
  if (!command) return false
  return command.includes('gateway.mjs') && command.includes('dsh-mobile-remote')
}

/**
 * Decide whether an instance record is live.
 *
 * @param record instance record from instances/<id>.json.
 * @param options.now current timestamp (for tests).
 * @param options.heartbeatMs configured heartbeat interval.
 * @param options.pidCheck set false in unit tests with fake PIDs.
 * @returns true when the owner process should still be considered running.
 */
export function isRecordLive(record, { now = Date.now(), heartbeatMs = DEFAULT_HEARTBEAT_MS, pidCheck = true } = {}) {
  if (!record || typeof record !== 'object') return false
  if (record.state === 'stopped') return false
  const updated = Date.parse(record.updatedAt ?? record.startedAt ?? '')
  if (!Number.isFinite(updated)) return false
  if (now - updated > staleAfterMs(heartbeatMs)) return false
  if (pidCheck && Number.isInteger(record.pid) && record.pid > 0) {
    if (!isProcessAlive(record.pid)) return false
  }
  return true
}

/**
 * Terminate a process only when the predicate still identifies it as ours.
 * Used by startup migration to stop the old helper and by supervisors.
 */
export async function stopProcess(pid, predicate, { timeoutMs = 2000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false
  if (typeof predicate === 'function' && !predicate(pid)) return false
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return false
  }
  const attempts = Math.max(1, Math.ceil(timeoutMs / 100))
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isProcessAlive(pid)) return true
    await sleep(100)
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
  return true
}
