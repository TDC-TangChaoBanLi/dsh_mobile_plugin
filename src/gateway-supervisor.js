/**
 * 文件作用：监督插件内置的网关进程。
 *
 * 网关是机器级进程：一台机器只运行一个，多个 DSH 实例共享。启动过程由
 * gateway.lock 串行化；进程号和端口写在 gateway.pid，DSH 重启后可以复用。
 */
import { spawn } from 'node:child_process'
import { promises as fs, closeSync, openSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_GATEWAY_LISTEN } from './constants.js'
import { classifyGatewayFailure } from './gateway-errors.js'
import { nowIso, sleep } from './util.js'

const GATEWAY_VERSION = '0.1.0'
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
  }

  get logPath() {
    return join(this.state.dir, 'gateway.log')
  }

  async status() {
    return {
      running: this.running,
      pid: this.pid,
      port: this.port,
      version: GATEWAY_VERSION,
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
    if (saved?.pid && isProcessAlive(saved.pid) && isOurGateway(saved.pid)) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await sleep(250)
        const latest = await this.state.loadGatewayState()
        if (latest?.pid === saved.pid && await this.adopt(latest)) return this.status()
        if (!isProcessAlive(saved.pid)) break
      }
      await stopPid(saved.pid)
    }
    return this.spawnLocked()
  }

  async adopt(saved) {
    if (!saved?.port) return false
    if (!(await this.portOpen(saved.port))) return false
    this.running = true
    this.port = saved.port
    this.pid = saved.pid ?? null
    this.startedAt = saved.startedAt ?? null
    this.lastError = null
    this.lastErrorKind = null
    return true
  }

  /** 在持有网关锁时启动子进程，并根据本次新增日志归类失败原因。 */
  async spawnLocked() {
    const listen = this.listenAddress()
    await rotateLog(this.logPath)
    const logStart = await fileSize(this.logPath)
    const logFd = openSync(this.logPath, 'a', 0o600)
    let child
    try {
      child = spawn(process.execPath, [this.gatewayPath, '--state-dir', this.state.dir], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          DSH_MOBILE_STATE_DIR: this.state.dir,
          DSH_MOBILE_GATEWAY_VERSION: GATEWAY_VERSION,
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
      await stopPid(child.pid)
      const logLines = await this.logSince(logStart)
      const failure = classifyGatewayFailure({ logLines, listen, exited })
      throw this.fail(failure.kind, failure.message)
    }
    this.running = true
    this.port = state.port
    this.pid = child.pid
    this.startedAt = state.startedAt ?? nowIso()
    this.lastError = null
    this.lastErrorKind = null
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
      if (saved?.pid === pid && Number.isInteger(saved.port) && saved.port > 0) {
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
    if (pid) await stopPid(pid)
    this.running = false
    this.pid = null
    this.port = null
    this.startedAt = null
    this.lastError = null
    this.lastErrorKind = null
    await this.state.clearGatewayState()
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

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isOurGateway(pid) {
  if (process.platform !== 'linux') return true
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return command.includes('gateway.mjs') && command.includes('dsh-mobile-remote')
  } catch {
    return false
  }
}

async function stopPid(pid) {
  if (!pid || !isProcessAlive(pid) || !isOurGateway(pid)) return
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
