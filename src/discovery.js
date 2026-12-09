/**
 * Best-effort, read-only discovery of other DSH processes on this host. The
 * container's DSH runs under a different HOME in a different network namespace;
 * it is deliberately excluded so this plugin never presents or touches it.
 */
import { promises as fs, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { DEFAULT_DSH_PORT } from './constants.js'
import { isDshCommand } from './liveness.js'

export async function discoverOtherInstances({ selfPid = process.pid, selfPort = null, home = homedir(), max = 20 } = {}) {
  if (process.platform !== 'linux') return []
  let entries = []
  try {
    entries = await fs.readdir('/proc')
  } catch {
    return []
  }
  const results = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === selfPid) continue
    const command = readCmdline(pid)
    if (!command || !isDshCommand(command) || /--dump-config/.test(command)) continue
    const processHome = readEnvironment(pid, 'HOME')
    if (processHome && processHome !== home) continue
    const args = command.split('\u0000').filter(Boolean)
    const port = readFlag(args, '--port') ?? (/ web(?:\s|$)/.test(command) ? DEFAULT_DSH_PORT : null)
    if (selfPort && port === selfPort) continue
    results.push({
      pid,
      port: port === null ? null : Number(port),
      profile: readFlag(args, '--profile') ?? null,
      cwd: readCwd(pid),
      command: args.slice(0, 6).join(' '),
    })
    if (results.length >= max) break
  }
  return results
}

function readCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return null
  }
}

function readEnvironment(pid, name) {
  try {
    const text = readFileSync(`/proc/${pid}/environ`, 'utf8')
    for (const entry of text.split('\u0000')) {
      if (entry.startsWith(`${name}=`)) return entry.slice(name.length + 1)
    }
  } catch {
    // Permission denied or process gone.
  }
  return null
}

function readCwd(pid) {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

function readFlag(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) return args[index + 1] ?? null
    if (args[index].startsWith(`${name}=`)) return args[index].slice(name.length + 1)
  }
  return null
}
