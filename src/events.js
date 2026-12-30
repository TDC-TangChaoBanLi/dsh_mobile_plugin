/**
 * Session lifecycle collection. Turn boundaries and states that pause for the
 * user produce notification events; token-level streaming never enters the log.
 */
import { nowIso } from './util.js'

const ANOMALY_REASONS = new Set(['error', 'aborted', 'max-tokens', 'interrupted'])

/** Tools whose execution pauses the session until the human answers or reviews a plan. */
const WAITING_TOOL_REASONS = new Map([
  ['ask_user_question', 'question'],
  ['exit_plan_mode', 'plan'],
])

/**
 * 判断会话是否为子代理会话。
 *
 * 新版 DSH 把会话类型放在 `session.header.origin`；`parentSession` 也可能
 * 出现在侧边对话和 rewind 子会话上，不能单独用来判断子代理。旧版 DSH 没有
 * `header.origin` 时退回检查 `session.parentSession`。
 *
 * @param {object} session DSH 会话对象。
 * @returns {boolean} 子代理会话时为 true。
 */
export function isSubagentSession(session) {
  const header = session?.header
  if (header && typeof header === 'object') return header.origin === 'subagent'
  return Boolean(session?.parentSession)
}

export function mapTurnEnd(reason) {
  const kind = reason && typeof reason === 'object' ? String(reason.kind ?? '') : String(reason ?? '')
  if (kind === 'completed') return 'session.completed'
  if (ANOMALY_REASONS.has(kind)) return 'session.anomaly'
  return null
}

/**
 * Map a session event to a waiting reason when the turn is paused for the user.
 *
 * @param event DSH session event.
 * @param approvalPolicy effective approval policy for `approval/asked`; `'never'`
 *   rejects requests without waiting, so it produces no notification.
 * @returns `{ reason, toolName }` or null.
 */
export function mapUserWait(event, approvalPolicy) {
  const type = event?.type
  if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
    const name = String(event?.data?.name ?? '')
    const reason = WAITING_TOOL_REASONS.get(name)
    return reason ? { reason, toolName: name } : null
  }
  if (type === 'approval/asked') {
    if (approvalPolicy === 'never') return null
    return { reason: 'approval', toolName: String(event?.data?.toolName ?? '') }
  }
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
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start' || type === 'approval/asked') {
      this.touch()
      this.onWaitingEvent(session, id, event)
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
    if (isSubagentSession(session)) return
    this.appendEvent({
      type: mapped,
      sessionId: id,
      reason: String(event?.data?.reason?.kind ?? 'unknown'),
    })
  }

  /**
   * Emit a waiting event when a tool call or approval request pauses the session.
   *
   * @param session owning session.
   * @param id session id.
   * @param event DSH session event.
   */
  onWaitingEvent(session, id, event) {
    if (isSubagentSession(session)) return
    const approvalPolicy = event.type === 'approval/asked' ? this.approvalPolicy(session) : undefined
    const wait = mapUserWait(event, approvalPolicy)
    if (!wait) return
    this.appendEvent({
      type: 'session.waiting',
      sessionId: id,
      reason: wait.reason,
      toolName: wait.toolName || null,
    })
  }

  /**
   * Read the approval policy of a session without depending on a hard import.
   *
   * @param session owning session.
   * @returns `'ask'`, `'never'`, or the fallback `'ask'`.
   */
  approvalPolicy(session) {
    try {
      const approval = this.ctx.get?.('approval')
      return approval?.overrideOf?.(session) ?? approval?.config?.policy ?? 'ask'
    } catch (error) {
      this.logger.warn?.(`[dsh-mobile] could not read approval policy: ${String(error)}`)
      return 'ask'
    }
  }

  /**
   * Append a notification event with this instance's identity.
   *
   * @param event event payload without machine/instance fields.
   */
  appendEvent(event) {
    this.state.appendEvent({
      instanceId: this.instance.id,
      instanceName: this.instance.name(),
      ...event,
    }).catch((error) => {
      this.logger.warn?.(`[dsh-mobile] could not append session event: ${String(error)}`)
    })
  }
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.sessionId
  return typeof id === 'string' ? id : null
}
