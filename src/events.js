/**
 * Session lifecycle collection. Only turn boundaries produce notification
 * events; token-level streaming never enters the event log.
 */
import { nowIso } from './util.js'

const ANOMALY_REASONS = new Set(['error', 'aborted', 'max-tokens', 'interrupted'])

export function mapTurnEnd(reason) {
  const kind = reason && typeof reason === 'object' ? String(reason.kind ?? '') : String(reason ?? '')
  if (kind === 'completed') return 'session.completed'
  if (ANOMALY_REASONS.has(kind)) return 'session.anomaly'
  return null
}

export class SessionTracker {
  constructor(options) {
    this.ctx = options.ctx
    this.state = options.state
    this.instance = options.instance
    this.logger = options.logger ?? console
    this.active = new Set()
    this.live = new Set()
    this.lastActivityAt = null
    this.disposers = []
    this.attached = false
  }

  metrics() {
    return {
      activeSessions: this.active.size,
      liveSessions: this.live.size,
      lastActivityAt: this.lastActivityAt,
    }
  }

  attach() {
    if (this.attached) return
    this.attached = true
    const ctx = this.ctx
    this.disposers.push(ctx.on('session/created', (session) => {
      const id = sessionIdOf(session)
      if (id) this.live.add(id)
      this.touch()
    }))
    this.disposers.push(ctx.on('session/disposed', (session) => {
      const id = sessionIdOf(session)
      if (id) {
        this.live.delete(id)
        this.active.delete(id)
      }
      this.touch()
    }))
    this.disposers.push(ctx.on('session/event', (session, event) => {
      this.onSessionEvent(session, event)
    }))
  }

  detach() {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Disposal is best effort during shutdown.
      }
    }
    this.attached = false
  }

  touch() {
    this.lastActivityAt = nowIso()
  }

  onSessionEvent(session, event) {
    const id = sessionIdOf(session)
    const type = event?.type
    if (type === 'turn/start') {
      if (id) this.active.add(id)
      this.touch()
      return
    }
    if (type !== 'turn/end') {
      this.touch()
      return
    }
    if (id) this.active.delete(id)
    this.touch()
    const mapped = mapTurnEnd(event?.data?.reason)
    if (!mapped) return
    // Subagent sessions (delegated work) complete constantly; they still
    // contribute to active counts but do not raise user notifications.
    if (session && session.parentSession) return
    this.state.appendEvent({
      type: mapped,
      instanceId: this.instance.id,
      instanceName: this.instance.name(),
      sessionId: id,
      reason: String(event?.data?.reason?.kind ?? 'unknown'),
    }).catch((error) => {
      this.logger.warn?.(`[dsh-mobile] could not append session event: ${String(error)}`)
    })
  }
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.sessionId
  return typeof id === 'string' ? id : null
}
