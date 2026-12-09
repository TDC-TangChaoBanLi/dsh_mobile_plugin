/**
 * Optional OS autostart. Linux uses systemd user units; unsupported platforms
 * report a clear manual path instead of pretending to succeed. No unit is
 * overwritten unless it carries this plugin's management marker.
 *
 * The old dsh-mobile-helper.service is migrated to a gateway unit because the
 * helper now runs inside the gateway process.
 */
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from './env.js'
import { ensureDir } from './util.js'

const MARKER = '# Managed by dsh-mobile-remote'
const GATEWAY_UNIT = 'dsh-mobile-gateway.service'
const LEGACY_HELPER_UNIT = 'dsh-mobile-helper.service'

export class AutostartManager {
  constructor(options) {
    this.state = options.state
    this.env = options.env
    this.logger = options.logger ?? console
    this.home = options.home ?? homedir()
    this.systemdDir = options.systemdDir ?? join(this.home, '.config', 'systemd', 'user')
    this.run = options.run ?? runCommand
    this.cache = null
    this.cacheAt = 0
  }

  unitName(instanceId) {
    return `dsh-mobile-${instanceId}.service`
  }

  async status({ force = false } = {}) {
    if (!force && this.cache && Date.now() - this.cacheAt < 10000) return this.cache
    const result = await this.computeStatus()
    this.cache = result
    this.cacheAt = Date.now()
    return result
  }

  async computeStatus() {
    if (process.platform !== 'linux') {
      return {
        supported: false,
        platform: process.platform,
        note: '自动启动目前仅实现 Linux systemd 用户单元；Windows/macOS 请使用生成的命令手动配置。',
        gateway: { unit: GATEWAY_UNIT, enabled: false, active: false },
        instances: {},
      }
    }
    const saved = await this.state.loadAutostart()
    const instances = {}
    for (const [id, entry] of Object.entries(saved.instances ?? {})) {
      if (!entry?.unit) continue
      instances[id] = {
        unit: entry.unit,
        enabled: await this.unitEnabled(entry.unit),
        active: await this.unitActive(entry.unit),
      }
    }
    return {
      supported: true,
      platform: 'linux-systemd',
      note: null,
      gateway: {
        unit: GATEWAY_UNIT,
        enabled: await this.unitEnabled(GATEWAY_UNIT),
        active: await this.unitActive(GATEWAY_UNIT),
      },
      legacyHelper: {
        unit: LEGACY_HELPER_UNIT,
        enabled: await this.unitEnabled(LEGACY_HELPER_UNIT),
        active: await this.unitActive(LEGACY_HELPER_UNIT),
      },
      instances,
    }
  }

  async unitEnabled(unit) {
    const result = await this.run('systemctl', ['--user', 'is-enabled', unit], { timeout: 5000 })
    return result.ok && result.stdout.trim() === 'enabled'
  }

  async unitActive(unit) {
    const result = await this.run('systemctl', ['--user', 'is-active', unit], { timeout: 5000 })
    return result.ok && result.stdout.trim() === 'active'
  }

  /**
   * Enable the single gateway unit (helper included).
   *
   * @param options.gatewayPath path to gateway/gateway.mjs.
   * @param options.stateDir machine state directory.
   */
  async enableGateway({ gatewayPath, stateDir }) {
    this.cache = null
    if (process.platform !== 'linux') return this.unsupported()
    await ensureDir(this.systemdDir, 0o700)
    const unitPath = join(this.systemdDir, GATEWAY_UNIT)
    const existing = await readText(unitPath)
    if (existing !== null && !existing.includes(MARKER)) {
      return { ok: false, error: `${GATEWAY_UNIT} exists and is not managed by this plugin` }
    }
    const content = [
      MARKER,
      '[Unit]',
      'Description=DSH Mobile gateway (helper built in)',
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `Environment=${systemdQuote(`DSH_MOBILE_STATE_DIR=${stateDir}`)}`,
      'Environment=ELECTRON_RUN_AS_NODE=1',
      `ExecStart=${systemdArg(process.execPath)} ${systemdArg(gatewayPath)} --state-dir ${systemdArg(stateDir)}`,
      'Restart=on-failure',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    await fs.writeFile(unitPath, content, { mode: 0o600 })
    const reload = await this.run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 })
    if (!reload.ok) return { ok: false, error: reload.stderr || reload.error }
    const enable = await this.run('systemctl', ['--user', 'enable', '--now', GATEWAY_UNIT], { timeout: 15000 })
    if (!enable.ok) return { ok: false, error: enable.stderr || enable.error }
    const saved = await this.state.loadAutostart()
    saved.gateway = { unit: GATEWAY_UNIT, enabledAt: new Date().toISOString() }
    delete saved.helper
    await this.state.saveAutostart(saved)
    // The old helper unit cannot coexist with the merged gateway.
    await this.disableLegacyHelper().catch(() => {})
    return { ok: true, unit: GATEWAY_UNIT }
  }

  async disableGateway() {
    this.cache = null
    if (process.platform !== 'linux') return this.unsupported()
    const saved = await this.state.loadAutostart()
    const unit = saved.gateway?.unit ?? GATEWAY_UNIT
    const disable = await this.run('systemctl', ['--user', 'disable', '--now', unit], { timeout: 15000 })
    await fs.rm(join(this.systemdDir, unit), { force: true })
    await this.run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 })
    delete saved.gateway
    delete saved.helper
    await this.state.saveAutostart(saved)
    return { ok: disable.ok || isMissingUnit(disable), error: disable.ok ? null : disable.stderr }
  }

  /** Remove the pre-merge helper unit if it is still present. */
  async disableLegacyHelper() {
    this.cache = null
    if (process.platform !== 'linux') return { ok: true, skipped: true }
    const saved = await this.state.loadAutostart()
    const unit = saved.helper?.unit ?? LEGACY_HELPER_UNIT
    const disable = await this.run('systemctl', ['--user', 'disable', '--now', unit], { timeout: 15000 })
    await fs.rm(join(this.systemdDir, unit), { force: true })
    await this.run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 })
    if (saved.helper) delete saved.helper
    await this.state.saveAutostart(saved)
    return { ok: disable.ok || isMissingUnit(disable), error: disable.ok ? null : disable.stderr }
  }

  async enableInstance({ instanceId, profile, cwd, tailnetHost }) {
    this.cache = null
    if (process.platform !== 'linux') return this.unsupported()
    await ensureDir(this.systemdDir, 0o700)
    const unit = this.unitName(instanceId)
    const unitPath = join(this.systemdDir, unit)
    const existing = await readText(unitPath)
    if (existing !== null && !existing.includes(MARKER)) {
      return { ok: false, error: `${unit} exists and is not managed by this plugin` }
    }
    const args = process.argv.slice(1).filter((arg) => !String(arg).startsWith('--trusted-host'))
    if (tailnetHost) args.push('--trusted-host', tailnetHost)
    const command = [process.execPath, ...args].map(systemdArg).join(' ')
    const path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    const content = [
      MARKER,
      '[Unit]',
      `Description=DSH Mobile DSH instance ${instanceId}`,
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${systemdQuote(cwd)}`,
      `Environment=${systemdQuote(`PATH=${path}`)}`,
      'EnvironmentFile=-%h/.dsh/.env',
      `ExecStart=${command}`,
      'Restart=on-failure',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    await fs.writeFile(unitPath, content, { mode: 0o600 })
    const reload = await this.run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 })
    if (!reload.ok) return { ok: false, error: reload.stderr || reload.error }
    const enable = await this.run('systemctl', ['--user', 'enable', '--now', unit], { timeout: 15000 })
    if (!enable.ok) return { ok: false, error: enable.stderr || enable.error }
    const saved = await this.state.loadAutostart()
    saved.instances = saved.instances ?? {}
    saved.instances[instanceId] = { unit, profile, enabledAt: new Date().toISOString() }
    await this.state.saveAutostart(saved)
    return { ok: true, unit }
  }

  async disableInstance(instanceId) {
    this.cache = null
    if (process.platform !== 'linux') return this.unsupported()
    const saved = await this.state.loadAutostart()
    const unit = saved.instances?.[instanceId]?.unit ?? this.unitName(instanceId)
    const disable = await this.run('systemctl', ['--user', 'disable', '--now', unit], { timeout: 15000 })
    await fs.rm(join(this.systemdDir, unit), { force: true })
    await this.run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 })
    if (saved.instances) delete saved.instances[instanceId]
    await this.state.saveAutostart(saved)
    return { ok: disable.ok || isMissingUnit(disable), error: disable.ok ? null : disable.stderr }
  }

  async cleanup() {
    this.cache = null
    if (process.platform !== 'linux') return { ok: true, unsupported: true }
    await this.disableLegacyHelper().catch(() => {})
    await this.disableGateway().catch(() => {})
    const saved = await this.state.loadAutostart()
    for (const id of Object.keys(saved.instances ?? {})) await this.disableInstance(id)
    return { ok: true }
  }

  unsupported() {
    return {
      ok: false,
      error: '当前平台未实现一键自启；Linux 使用 systemd 用户单元，Windows/macOS 请手动创建启动项。',
    }
  }
}

function systemdArg(value) {
  const text = String(value)
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function systemdQuote(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function isMissingUnit(result) {
  const text = `${result?.stderr ?? ''}\n${result?.error ?? ''}`.toLowerCase()
  return /not loaded|not found|does not exist|no such file/.test(text)
}

async function readText(path) {
  try {
    return await fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}
