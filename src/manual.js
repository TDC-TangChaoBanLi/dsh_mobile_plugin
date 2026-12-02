/**
 * Manual public-access configuration for environments where the plugin cannot
 * see Tailscale (for example a WSL DSH behind a Windows Tailscale Serve rule).
 *
 * The user supplies the public tailnet host, the helper HTTPS port, and the
 * current instance HTTPS port. The plugin does not call Tailscale in this mode;
 * it only uses these values to build the permanent link, QR code, and instance
 * access URL.
 */

/** @returns a trimmed hostname without scheme, path, or port, or null. */
export function normalizeManualHost(value) {
  let host = String(value ?? '').trim().toLowerCase()
  host = host.replace(/^[a-z]+:\/\//, '')
  host = host.split('/')[0]
  host = host.replace(/:\d+$/, '')
  host = host.replace(/\.$/, '')
  if (host.length === 0 || host.length > 253) return null
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) return null
  return host
}

/** @returns an integer TCP port in 1..65535, or null. */
export function normalizeManualPort(value) {
  if (value === null || value === undefined || value === '') return null
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null
}

/**
 * Normalize one manual settings object from disk or the API.
 * @param value - untrusted settings value.
 * @returns a complete manual-mode object with valid fields or nulls.
 */
export function normalizeManual(value) {
  const source = value && typeof value === 'object' ? value : {}
  const ports = source.instanceHttpsPorts && typeof source.instanceHttpsPorts === 'object'
    ? source.instanceHttpsPorts
    : {}
  const instanceHttpsPorts = {}
  for (const [id, port] of Object.entries(ports)) {
    if (!/^[a-f0-9]{6,64}$/i.test(id)) continue
    const normalized = normalizeManualPort(port)
    if (normalized !== null) instanceHttpsPorts[id] = normalized
  }
  return {
    enabled: source.enabled === true,
    host: normalizeManualHost(source.host),
    helperHttpsPort: normalizeManualPort(source.helperHttpsPort),
    instanceHttpsPorts,
  }
}

/**
 * Project manual settings for one instance.
 * @param manual - normalized manual settings.
 * @param instanceId - current DSH instance id.
 * @returns host, ports, and whether all values needed for pairing are present.
 */
export function manualForInstance(manual, instanceId) {
  const instanceHttpsPort = manual.instanceHttpsPorts[instanceId] ?? null
  const portsDiffer = instanceHttpsPort === null || manual.helperHttpsPort === null
    || instanceHttpsPort !== manual.helperHttpsPort
  return {
    enabled: manual.enabled,
    host: manual.host,
    helperHttpsPort: manual.helperHttpsPort,
    instanceHttpsPort,
    ready: manual.enabled && Boolean(manual.host) && manual.helperHttpsPort !== null
      && instanceHttpsPort !== null && portsDiffer,
  }
}

/**
 * The two Serve commands the operator must run where Tailscale lives.
 * The target address is a placeholder because only the operator knows how that
 * machine reaches the DSH/helper loopback ports.
 * @param manual - normalized manual settings.
 * @param instanceId - current DSH instance id.
 * @param helperHttpPort - helper loopback port.
 * @param dshPort - current DSH loopback port.
 * @returns command lines for display; empty when values are incomplete.
 */
export function manualCommands(manual, instanceId, helperHttpPort, dshPort) {
  const view = manualForInstance(manual, instanceId)
  if (!view.ready || !Number.isInteger(helperHttpPort) || !Number.isInteger(dshPort)) return []
  return [
    `tailscale serve --bg --https=${view.helperHttpsPort} http://<target-address>:${helperHttpPort}`,
    `tailscale serve --bg --https=${view.instanceHttpsPort} http://<target-address>:${dshPort}`,
  ]
}
