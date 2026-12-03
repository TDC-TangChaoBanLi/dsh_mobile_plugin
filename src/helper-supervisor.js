/**
 * Supervises the independent helper process. The helper is intentionally
 * detached: it must outlive the DSH process so permanent links keep working
 * across DSH restarts.
 *
 * 启动过程由机器级锁串行化，因此共享同一状态目录的两个 DSH 实例会复用同一个
 * helper，而不是争抢同一个回环端口；helper 在首选端口被占用时会改用操作系统
 * 分配的空闲端口。
 */
import { spawn } from 'node:child_process'
import { promises as fs, closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nowIso, sleep } from './util.js'

const HELPER_VERSION = '0.1.0'
const LOG_LIMIT = 2 * 1024 * 1024
const DEFAULT_HELPER_PORT = 39765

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
    if (await this.adopt(await this.state.loadHelperState())) return this.status()
    if (this.state.config?.settings?.autoStartHelper === false) {
      this.running = false
      return this.status()
    }
    return this.state.withHelperLock(() => this.ensureLocked())
  }

  async ensureLocked() {
    await this.state.reloadConfig()
    const saved = await this.state.loadHelperState()
    if (await this.adopt(saved)) return this.status()
    // A previous activation spawned it but health is still settling. Wait
    // briefly instead of spawning a duplicate helper.
    if (saved?.pid && isProcessAlive(saved.pid) && isOurHelper(saved.pid)) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await sleep(250)
        const latest = await this.state.loadHelperState()
        if (latest?.pid === saved.pid && await this.adopt(latest)) return this.status()
        if (!isProcessAlive(saved.pid)) break
      }
      await stopPid(saved.pid)
    }
    if (this.state.config?.settings?.autoStartHelper === false) {
      this.running = false
      return this.status()
    }
    return this.spawnLocked()
  }

  /**
   * 复用共享状态目录中记录且健康检查通过的 helper。
   * @returns 当前内存状态是否已经指向该 helper。
   */
  async adopt(saved) {
    if (!saved?.port) return false
    if (!(await this.healthy(saved.port))) return false
    this.running = true
    this.port = saved.port
    this.pid = saved.pid ?? null
    this.startedAt = saved.startedAt ?? null
    this.lastError = null
    this.failures = 0
    return true
  }

  /** 在调用方持有机器级 helper 锁时启动 helper 进程。 */
  async spawnLocked() {
    const configured = this.state.config?.ports?.helperHttp
    const preferred = Number.isInteger(configured) && configured > 0 && configured <= 65535
      ? configured
      : DEFAULT_HELPER_PORT
    await rotateLog(this.logPath)
    const logFd = openSync(this.logPath, 'a', 0o600)
    let child
    try {
      child = spawn(process.execPath, [this.helperPath, '--state-dir', this.state.dir, '--port', String(preferred)], {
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
    const port = await this.waitForHelperPort(child.pid, preferred)
    if (port === null) {
      await stopPid(child.pid)
      this.lastError = 'helper did not report a listening port'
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
    // 保存实际端口，后续重启优先复用同一个端口。
    await this.state.updateConfig((config) => ({
      ...config,
      ports: { ...config.ports, helperHttp: port },
    }))
    await this.state.saveHelperState({
      v: 1,
      pid: child.pid,
      port,
      version: HELPER_VERSION,
      startedAt: this.startedAt,
    })
    return this.status()
  }

  /**
   * 等待 helper 进程公布它实际绑定的端口。
   * 对不公布端口的旧 helper，退回使用请求的端口。
   * @returns 实际监听端口；进程已经退出时返回 null。
   */
  async waitForHelperPort(pid, fallbackPort) {
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      const saved = await this.state.loadHelperState().catch(() => null)
      if (saved?.pid === pid && Number.isInteger(saved.port) && saved.port > 0) return saved.port
      if (!isProcessAlive(pid)) return null
      await sleep(100)
    }
    return isProcessAlive(pid) ? fallbackPort : null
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
