/**
 * DSH Mobile remote-access plugin: environment detection, Tailscale Serve
 * ownership, per-instance registration, a detached helper, and the Settings
 * page at Settings → DSH Mobile.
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
import { HelperSupervisor } from './src/helper-supervisor.js'
import { InstanceReporter } from './src/instances.js'
import { StateStore } from './src/state.js'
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

  const environment = new EnvironmentService({
    tailscaleBin: state.config?.settings?.tailscaleBin ?? null,
    fallbackBin: config.tailscaleBin,
  })
  const helper = new HelperSupervisor({ state, env: environment, logger })
  const gatewaySupervisor = new GatewaySupervisor({ state, logger })
  const serve = new GatewayManager({ state, env: environment, supervisor: gatewaySupervisor, logger })
  const tracker = new SessionTracker({ ctx, state, logger })
  const instance = new InstanceReporter({
    ctx,
    state,
    env: environment,
    logger,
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
        const records = await state.listInstances()
        const helperStatus = await helper.status()
        const result = await serve.reconcile({
          helperPort: helperStatus.port,
          instances: records.map((record) => ({ id: record.id, dshPort: record.dshPort })),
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
    helper,
    serve,
    autostart,
    instance,
    events: tracker,
    reconcile,
    discover: discoverOtherInstances,
    logger,
  })
  const disposeRoutes = api.register()

  let reconcileTimer = null
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (reconcileTimer) clearInterval(reconcileTimer)
    helper.stopMonitor()
    tracker.detach()
    disposeRoutes()
    void instance.stop().catch(() => {})
  }

  try {
    await instance.start()
    await helper.ensure().catch((error) => {
      logger.warn?.(`[dsh-mobile] helper unavailable: ${redactSecrets(error?.message ?? error)}`)
    })
    await reconcile().catch((error) => {
      logger.warn?.(`[dsh-mobile] serve reconcile failed: ${redactSecrets(error?.message ?? error)}`)
    })
    helper.startMonitor()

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
