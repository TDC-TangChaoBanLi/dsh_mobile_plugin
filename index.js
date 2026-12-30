/**
 * DSH Mobile remote-access plugin: environment detection, a single gateway
 * process that also serves the read-only helper, per-instance registration, and
 * the Settings page at Settings → DSH Mobile.
 *
 * Host half only; the browser half lives in client.js.
 */
import { homedir } from 'node:os'
import { PluginApi } from './src/api.js'
import { AutostartManager } from './src/autostart.js'
import { discoverOtherInstances } from './src/discovery.js'
import { EnvironmentService } from './src/env.js'
import { SessionTracker } from './src/events.js'
import { GatewayManager } from './src/gateway.js'
import { GatewaySupervisor } from './src/gateway-supervisor.js'
import { detectProfile, InstanceReporter } from './src/instances.js'
import { migrateLegacyState } from './src/migrate.js'
import { pruneConfig, reapInstances } from './src/reaper.js'
import { StateStore } from './src/state.js'
import { isDesktopRuntime } from './src/runtime.js'
import { addTrustedHost, liveTrustStatus } from './src/trust.js'
import { redactSecrets, resolveStateDir } from './src/util.js'

export const name = 'dsh-mobile-remote'

export const inject = ['webServer', 'connection']

const autoTrustAttempted = new Set()

export async function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const logger = ctx.logger ?? console
  const state = new StateStore({
    home: homedir(),
    dir: resolveStateDir(homedir(), config.stateDirectory ?? process.env.DSH_MOBILE_STATE_DIR),
  })
  try {
    await state.init()
  } catch (error) {
    logger.error?.(`[dsh-mobile] cannot initialize state: ${redactSecrets(error?.message ?? error)}`)
    return
  }

  const profile = detectProfile()
  const port = ctx.webServer.port
  const migration = await migrateLegacyState({
    state,
    profile,
    port,
    pid: process.pid,
    logger,
  }).catch((error) => {
    logger.warn?.(`[dsh-mobile] state migration failed: ${redactSecrets(error?.message ?? error)}`)
    return null
  })

  const environment = new EnvironmentService({
    tailscaleBin: state.config?.settings?.tailscaleBin ?? null,
    fallbackBin: config.tailscaleBin,
  })
  const desktop = isDesktopRuntime()
  const gatewaySupervisor = new GatewaySupervisor({ state, logger, tieToParent: desktop })
  const serve = new GatewayManager({ state, env: environment, supervisor: gatewaySupervisor, logger })
  const tracker = new SessionTracker({ ctx, state, logger })
  const instance = new InstanceReporter({
    ctx,
    state,
    env: environment,
    logger,
    profile,
    port,
    id: migration?.currentId,
    metrics: () => tracker.metrics(),
  })
  const autostart = new AutostartManager({ state, env: environment, logger })
  tracker.instance = instance
  tracker.attach()

  let reconcileChain = Promise.resolve(null)
  const reconcile = () => {
    reconcileChain = reconcileChain
      .catch(() => null)
      .then(async () => {
        await reapInstances({
          state,
          currentPid: process.pid,
          heartbeatMs: state.config?.settings?.heartbeatMs ?? 10000,
          logger,
        }).catch((error) => {
          logger.warn?.(`[dsh-mobile] instance reap failed: ${redactSecrets(error?.message ?? error)}`)
        })
        await pruneConfig({
          state,
          records: await state.listInstances(),
          keepIds: [instance.id],
        }).catch((error) => {
          logger.warn?.(`[dsh-mobile] config prune failed: ${redactSecrets(error?.message ?? error)}`)
        })
        const records = await state.listInstances()
        const result = await serve.reconcile({
          instances: records.map((record) => ({
            id: record.id,
            dshPort: record.dshPort,
            startedAt: record.startedAt,
          })),
        })
        await instance.write().catch(() => {})
        return result
      })
    return reconcileChain
  }

  const api = new PluginApi({
    ctx,
    state,
    env: environment,
    serve,
    autostart,
    instance,
    events: tracker,
    reconcile,
    reap: (options = {}) => reapInstances({
      state,
      currentPid: process.pid,
      heartbeatMs: state.config?.settings?.heartbeatMs ?? 10000,
      logger,
      ...options,
    }),
    discover: discoverOtherInstances,
    logger,
  })
  const disposeRoutes = api.register()

  let reconcileTimer = null
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (reconcileTimer) clearInterval(reconcileTimer)
    gatewaySupervisor.stopMonitor()
    tracker.detach()
    disposeRoutes()
    const tasks = [instance.stop().catch(() => {})]
    if (desktop) {
      // 桌面端退出时必须带走自己启动的网关，否则同一可执行文件仍被占用，
      // 桌面自动更新无法替换文件并重启到新版本。
      tasks.push(gatewaySupervisor.stopOwned().catch((error) => {
        logger.warn?.(`[dsh-mobile] could not stop owned gateway: ${redactSecrets(error?.message ?? error)}`)
      }))
    }
    await Promise.allSettled(tasks)
  }

  try {
    await instance.start()
    await reconcile().catch((error) => {
      logger.warn?.(`[dsh-mobile] serve reconcile failed: ${redactSecrets(error?.message ?? error)}`)
    })
    gatewaySupervisor.startMonitor()

    // Migrate an enabled legacy helper autostart unit to the merged gateway.
    void (async () => {
      const saved = await state.loadAutostart().catch(() => null)
      if (!saved?.helper || saved?.gateway) return
      const result = await autostart.enableGateway({
        gatewayPath: gatewaySupervisor.gatewayPath,
        stateDir: state.dir,
      })
      if (!result?.ok) logger.warn?.(`[dsh-mobile] could not migrate helper autostart: ${result?.error ?? 'unknown error'}`)
    })()

    // Make the tailnet authority persistent on first activation so a normal
    // `dsh --profile web` start needs no --trusted-host flag. The edit goes
    // through DSH's supported ConfigEditor and restarts only the Connection row.
    if (config.autoTrustHost !== false) {
      void (async () => {
        const origin = serve.last?.primaryOrigin
        if (!origin) return
        let parsed
        try {
          parsed = new URL(origin)
        } catch {
          return
        }
        const host = parsed.hostname
        const trustPort = Number(parsed.port || 443)
        if (!host || autoTrustAttempted.has(host)) return
        if (liveTrustStatus(ctx, host, trustPort) !== false) return
        autoTrustAttempted.add(host)
        try {
          const result = await addTrustedHost(ctx, host)
          logger.info?.(`[dsh-mobile] trusted-host written for ${result.host}`)
        } catch (error) {
          logger.warn?.(`[dsh-mobile] could not auto-write trusted-host: ${redactSecrets(error?.message ?? error)}`)
        }
      })()
    }

    reconcileTimer = setInterval(() => {
      reconcile().catch((error) => {
        logger.warn?.(`[dsh-mobile] reconcile failed: ${redactSecrets(error?.message ?? error)}`)
      })
    }, 30000)
    reconcileTimer.unref?.()
  } catch (error) {
    logger.warn?.(`[dsh-mobile] startup failed: ${redactSecrets(error?.message ?? error)}`)
  }

  ctx.effect(() => dispose, 'dsh-mobile-remote: lifecycle')
}
