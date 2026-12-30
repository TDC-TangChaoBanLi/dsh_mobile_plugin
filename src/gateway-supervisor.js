/**
 * 文件作用：监督插件内置的网关进程。
 *
 * 网关是机器级进程：一台机器只运行一个，多个 DSH 实例共享；它同时内置只读
 * helper，不再启动第二个 helper 进程。启动过程由 gateway.lock 串行化；进程号、
 * 端口和版本写在 gateway.pid，DSH 重启后可以复用，版本变化时会主动替换旧进程。
 */
import { spawn } from 'node:child_process'
import { promises as fs, closeSync, openSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_GATEWAY_LISTEN, GATEWAY_VERSION } from './constants.js'
import { classifyGatewayFailure } from './gateway-errors.js'
import { isGatewayProcess, isProcessAlive, stopProcess } from './liveness.js'
import { nowIso, sleep } from './util.js'

const VERSION = GATEWAY_VERSION
const LOG_LIMIT = 2 * 1024 * 1024

export class GatewaySupervisor {
  constructor(options) {
    this.state = options.state
    this.logger = options.logger ?? console
    this.gatewayPath = options.gatewayPath ?? fileURLToPath(new URL('../gateway/gateway.mjs', import.meta.url))
    this.running = false
    this.port = null
    this.pid = null
    this.startedAt = null
    this.lastError = null
    this.lastErrorKind = null
    this.restarting = false
    this.failures = 0
    this.monitorTimer = null
    // 桌面端把网关生命周期绑定到当前 DSH 进程，避免 DSH 退出后仍占用桌面程序文件。
    this.tieToParent = options.tieToParent === true
    this.ownedPid = null
  }

  get logPath() {
    return join(this.state.dir, 'gateway.log')
  }

  async status() {
    return {
      running: this.running,
      healthy: this.running,
      pid: this.pid,
      port: this.port,
      version: VERSION,
      startedAt: this.startedAt,
      error: this.lastError,
      errorKind: this.lastErrorKind,
    }
  }

  async ensure() {
    if (this.running && await this.healthy()) return this.status()
    if (await this.adopt(await this.state.loadGatewayState())) return this.status()
    try {
      return await this.state.withGatewayLock(() => this.ensureLocked())
    } catch (error) {
      if (error?.gatewayKind) throw error
      if (/timed out waiting for lock/i.test(String(error?.message ?? error))) {
        throw this.fail(
          'gateway-lock-timeout',
          '等待其它 DSH 实例完成网关启动超时。请稍后重试；如果一直失败，检查状态目录下的 locks/gateway.lock。',
        )
      }
      throw this.fail('gateway-spawn-failed', `内置网关启动失败：${String(error?.message ?? error)}`)
    }
  }

  async ensureLocked() {
    await this.state.reloadConfig()
    const saved = await this.state.loadGatewayState()
    if (await this.adopt(saved)) return this.status()
    if (saved?.pid && isProcessAlive(saved.pid) && isGatewayProcess(saved.pid)) {
      if (saved.version !== VERSION) {
        // Older releases run a helper proxy in the gateway. Replace it so the
        // in-process helper and new gateway.json schema take effect.
        await stopProcess(saved.pid, isGatewayProcess)
      } else {
        for (let attempt = 0; attempt < 12; attempt += 1) {
          await sleep(250)
          const latest = await this.state.loadGatewayState()
          if (latest?.pid === saved.pid && await this.adopt(latest)) return this.status()
          if (!isProcessAlive(saved.pid)) break
        }
        await stopProcess(saved.pid, isGatewayProcess)
      }
    }
    return this.spawnLocked()
  }

  async adopt(saved) {
    if (!saved?.port) return false
    if (saved.version !== VERSION) return false
    if (!(await this.portOpen(saved.port))) return false
    this.running = true
    this.port = saved.port
    this.pid = saved.pid ?? null
    this.ownedPid = null
    this.startedAt = saved.startedAt ?? null
    this.lastError = null
    this.lastErrorKind = null
    this.failures = 0
    return true
  }

  /** 在持有网关锁时启动子进程，并根据本次新增日志归类失败原因。 */
  async spawnLocked() {
    const listen = this.listenAddress()
    await rotateLog(this.logPath)
    const logStart = await fileSize(this.logPath)
    const logFd = openSync(this.logPath, 'a', 0o600)
    const stdio = ['ignore', logFd, logFd]
    if (this.tieToParent) stdio.push('ipc')
    let child
    try {
      child = spawn(process.execPath, [this.gatewayPath, '--state-dir', this.state.dir], {
        detached: true,
        stdio,
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          DSH_MOBILE_STATE_DIR: this.state.dir,
          DSH_MOBILE_GATEWAY_VERSION: VERSION,
          ...this.tieToParent ? { DSH_MOBILE_PARENT_PID: String(process.pid) } : {},
        },
      })
    } catch (error) {
      throw this.fail(
        'gateway-process-failed',
        `无法创建内置网关进程：${String(error?.message ?? error)}`,
      )
    } finally {
      closeSync(logFd)
    }
    if (this.tieToParent) child.channel?.unref?.()
    child.unref()
    if (!child.pid) {
      throw this.fail(
        'gateway-process-failed',
        '内置网关进程没有启动。请检查 DSH 进程的可执行文件是否允许以 Node 模式运行。',
      )
    }
    const state = await this.waitForState(child.pid)
    if (!state) {
      const exited = !isProcessAlive(child.pid)
      await stopProcess(child.pid, isGatewayProcess)
      const logLines = await this.logSince(logStart)
      const failure = classifyGatewayFailure({ logLines, listen, exited })
      throw this.fail(failure.kind, failure.message)
    }
    this.running = true
    this.port = state.port
    this.pid = child.pid
    this.ownedPid = this.tieToParent ? child.pid : null
    this.startedAt = state.startedAt ?? nowIso()
    this.lastError = null
    this.lastErrorKind = null
    this.failures = 0
    return this.status()
  }

  /** 当前配置里的监听地址；配置尚未加载时退回默认值。 */
  listenAddress() {
    const configured = this.state.config?.settings?.gateway?.listen
    return typeof configured === 'string' && configured ? configured : DEFAULT_GATEWAY_LISTEN
  }

  /** 读取日志文件中从指定字节位置之后的内容，只用于分析本次启动。 */
  async logSince(offset = 0) {
    try {
      const buffer = await fs.readFile(this.logPath)
      return buffer.subarray(Math.max(0, offset)).toString('utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  /** 记录失败原因，并返回带原因的 Error，供上层原样放进接入状态。 */
  fail(kind, message) {
    this.lastErrorKind = kind
    this.lastError = message
    const error = new Error(message)
    error.gatewayKind = kind
    return error
  }

  async waitForState(pid) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const saved = await this.state.loadGatewayState().catch(() => null)
      if (saved?.pid === pid && saved.version === VERSION && Number.isInteger(saved.port) && saved.port > 0) {
        if (await this.portOpen(saved.port)) return saved
      }
      if (!isProcessAlive(pid)) return null
      await sleep(100)
    }
    return null
  }

  async portOpen(port) {
    return new Promise((resolve) => {
      if (!Number.isInteger(port) || port <= 0) return resolve(false)
      const socket = connect({ host: '127.0.0.1', port })
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(1000, () => finish(false))
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
  }

  async healthy() {
    if (this.port) return this.portOpen(this.port)
    return false
  }

  startMonitor() {
    if (this.monitorTimer) return
    this.monitorTimer = setInterval(() => {
      this.tick().catch((error) => {
        this.logger.warn?.(`[dsh-mobile] gateway monitor failed: ${String(error)}`)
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
      // A disabled gateway must stay stopped even if this DSH stays alive.
      if (this.state.config?.settings?.gateway?.enabled === false) return
      await this.ensure()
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
    const saved = await this.state.loadGatewayState()
    const pid = saved?.pid ?? this.pid
    if (pid) await stopProcess(pid, isGatewayProcess)
    this.running = false
    this.pid = null
    this.ownedPid = null
    this.port = null
    this.startedAt = null
    this.lastError = null
    this.lastErrorKind = null
    this.failures = 0
    await this.state.clearGatewayState()
    return this.status()
  }

  /**
   * 停止由当前进程启动的网关，供桌面端 DSH 退出时释放可执行文件。
   *
   * 只停止自己启动的那个进程；如果状态文件已经指向其他进程启动的新网关，
   * 保持不动，避免多个 DSH 实例之间互相误杀。
   *
   * @returns {Promise<boolean>} 已停止或确认无需停止时为 true，未拥有网关时为 false。
   */
  async stopOwned() {
    const owned = this.ownedPid
    if (!Number.isInteger(owned) || owned <= 0) return false
    this.ownedPid = null
    const saved = await this.state.loadGatewayState().catch(() => null)
    if (saved?.pid && saved.pid !== owned) return false
    await stopProcess(owned, isGatewayProcess)
    if (saved?.pid === owned) await this.state.clearGatewayState().catch(() => {})
    if (this.pid === owned) {
      this.running = false
      this.pid = null
      this.port = null
      this.startedAt = null
      this.lastError = null
      this.lastErrorKind = null
      this.failures = 0
    }
    return true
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

/** 读取文件大小；文件不存在时返回 0。 */
async function fileSize(path) {
  try {
    return (await fs.stat(path)).size
  } catch {
    return 0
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
