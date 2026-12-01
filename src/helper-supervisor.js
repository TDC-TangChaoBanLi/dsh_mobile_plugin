/**
 * Supervises the independent helper process. The helper is intentionally
 * detached: it must outlive the DSH process so permanent links keep working
 * across DSH restarts.
 */
import { spawn } from 'node:child_process'
import { promises as fs, closeSync, openSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nowIso, sleep } from './util.js'

const HELPER_VERSION = '0.1.0'
const LOG_LIMIT = 2 * 1024 * 1024

export class HelperSupervisor {
  constructor(options) {
    this.state = options.state
    this.env = options.env
    this.logger = options.logger ?? console
    this.helperPath = options.helperPath ?? fileURLToPath(new URL('../helper/helper.mjs', import.meta.url))
    this.running = false
    this.port = null
    this.pid = null
    this.startedAt = null
    this.lastError = null
    this.failures = 0
    this.monitorTimer = null
    this.restarting = false
  }

  get logPath() {
    return join(this.state.dir, 'helper.log')
  }

  async status() {
    return {
      running: this.running,
      healthy: this.running,
      pid: this.pid,
      port: this.port,
      version: HELPER_VERSION,
      startedAt: this.startedAt,
      error: this.lastError,
      autoStart: this.state.config?.settings?.autoStartHelper !== false,
    }
  }

  async ensure() {
    if (this.running && await this.healthy()) return this.status()
    const saved = await this.state.loadHelperState()
    if (saved?.port && await this.healthy(saved.port)) {
      this.running = true
      this.port = saved.port
      this.pid = saved.pid ?? null
      this.startedAt = saved.startedAt ?? null
      this.lastError = null
      return this.status()
    }
    if (saved?.pid && isProcessAlive(saved.pid) && isOurHelper(saved.pid)) {
      // A previous activation spawned it but health is still settling.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await sleep(250)
        if (await this.healthy(saved.port)) {
          this.running = true
          this.port = saved.port
          this.pid = saved.pid
          this.startedAt = saved.startedAt ?? null
          this.lastError = null
          return this.status()
        }
      }
      await stopPid(saved.pid)
    }
    if (this.state.config?.settings?.autoStartHelper === false) {
      this.running = false
      return this.status()
    }
    return this.spawn()
  }

  async spawn() {
    await this.state.reloadConfig()
    let port = this.state.config.ports.helperHttp ?? 39765
    for (let attempt = 0; attempt < 25; attempt += 1) {
      if (await isPortFree(port)) break
      port += 1
      if (attempt === 24) {
        this.lastError = `no free loopback port for helper near ${this.state.config.ports.helperHttp}`
        throw new Error(this.lastError)
      }
    }
    await this.state.updateConfig((config) => ({
      ...config,
      ports: { ...config.ports, helperHttp: port },
    }))
    await rotateLog(this.logPath)
    const logFd = openSync(this.logPath, 'a', 0o600)
    let child
    try {
      child = spawn(process.execPath, [this.helperPath, '--state-dir', this.state.dir, '--port', String(port)], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: {
          ...process.env,
          // DSH Desktop runs under Electron; this makes its executable behave
          // as a plain Node process when spawning the helper. Plain Node
          // ignores the variable, so the same code path works for dsh web.
          ELECTRON_RUN_AS_NODE: '1',
          DSH_MOBILE_STATE_DIR: this.state.dir,
          DSH_MOBILE_HELPER_VERSION: HELPER_VERSION,
        },
      })
    } finally {
      closeSync(logFd)
    }
    child.unref()
    if (!child.pid) {
      this.lastError = 'helper process did not start'
      throw new Error(this.lastError)
    }
    const started = await this.waitForHealth(port)
    if (!started) {
      await stopPid(child.pid)
      this.lastError = 'helper did not become healthy in time'
      throw new Error(this.lastError)
    }
    this.running = true
    this.port = port
    this.pid = child.pid
    this.startedAt = nowIso()
    this.lastError = null
    this.failures = 0
    await this.state.saveHelperState({
      v: 1,
      pid: child.pid,
      port,
      version: HELPER_VERSION,
      startedAt: this.startedAt,
    })
    return this.status()
  }

  async waitForHealth(port) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await this.healthy(port)) return true
      await sleep(250)
    }
    return false
  }

  async healthy(port = this.port) {
    if (!port) return false
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(1500),
      })
      if (!response.ok) return false
      const text = await response.text()
      const parsed = JSON.parse(text)
      return parsed?.ok === true && parsed?.v === 1
    } catch {
      return false
    }
  }

  startMonitor() {
    if (this.monitorTimer) return
    this.monitorTimer = setInterval(() => {
      this.tick().catch((error) => {
        this.logger.warn?.(`[dsh-mobile] helper monitor failed: ${String(error)}`)
      })
    }, 15000)
    this.monitorTimer.unref?.()
  }

  stopMonitor() {
    if (this.monitorTimer) clearInterval(this.monitorTimer)
    this.monitorTimer = null
  }

  async tick() {
    if (this.restarting) return
    if (!this.running) {
      if (this.state.config?.settings?.autoStartHelper !== false) await this.ensure()
      return
    }
    if (await this.healthy()) {
      this.failures = 0
      return
    }
    this.failures += 1
    if (this.failures >= 3) await this.restart()
  }

  async restart() {
    if (this.restarting) return this.status()
    this.restarting = true
    try {
      await this.stop()
      await sleep(300)
      return await this.ensure()
    } finally {
      this.restarting = false
    }
  }

  async stop() {
    const saved = await this.state.loadHelperState()
    const pid = saved?.pid ?? this.pid
    if (pid) await stopPid(pid)
    this.running = false
    this.pid = null
    this.port = null
    this.startedAt = null
    this.lastError = null
    this.failures = 0
    await this.state.clearHelperState()
    return this.status()
  }

  async logTail(lines = 60) {
    try {
      const text = await fs.readFile(this.logPath, 'utf8')
      return text.split('\n').filter(Boolean).slice(-lines)
    } catch {
      return []
    }
  }
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

async function rotateLog(path) {
  try {
    const stat = await fs.stat(path)
    if (stat.size > LOG_LIMIT) await fs.rename(path, `${path}.1`)
  } catch {
    // No existing log.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isOurHelper(pid) {
  if (process.platform !== 'linux') return true
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return command.includes('helper.mjs') && command.includes('dsh-mobile-remote')
  } catch {
    return false
  }
}

async function stopPid(pid) {
  if (!pid || !isProcessAlive(pid) || !isOurHelper(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!isProcessAlive(pid)) return
    await sleep(100)
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
