// Passive evidence from the current thread. Never inspect arbitrary page text.
type Availability = 'unknown' | 'ok' | 'unavailable'
interface Observation {
  type?: string; status?: string; tool?: string; computerUse?: string
  mcpServer?: string; action?: string; reason?: string; resultUnknown?: boolean
  sessionGranted?: boolean; submitting?: boolean
}
const outcomes = new Set(['plugin_unavailable', 'desktop_pipe_failed', 'browser_host_unavailable',
  'denied', 'blocked', 'tool_failed', 'desktop_ok', 'chrome_ok', 'tool_ok', 'unknown'])

export function computerUseSummary(messages: Observation[]) {
  let desktop: Availability = 'unknown', chrome: Availability = 'unknown', plugin: Availability = 'unknown'
  let last = 'unknown', pending = '', restricted = false
  for (const m of messages) {
    if (m.type === 'mcp_elicitation_request' && m.mcpServer === 'cua_repl') {
      plugin = 'ok'
      if (m.status === 'pending') pending = m.resultUnknown ? 'unconfirmed' : m.submitting ? 'pending' : 'waiting'
      else if (m.action === 'decline' || m.action === 'cancel') {
        restricted = true
        last = m.action === 'decline' ? 'denied' : 'cancel'
      } else if (m.action === 'accept') {
        // Tool results update the earlier call row. The grant must not
        // hide the outcome of the operation it allowed.
        if (last === 'unknown') last = m.sessionGranted ? 'grantedSession' : 'granted'
      } else {
        last = 'elsewhere'
        restricted = true
      }
      continue
    }
    if (m.type !== 'tool_call' || m.tool !== 'cua_repl/js') continue
    const outcome = m.computerUse
    if (!outcome || !outcomes.has(outcome)) {
      last = m.status === 'running' ? 'active' : m.status === 'failed' ? 'tool_failed' : 'unknown'
      continue
    }
    last = outcome
    if (outcome === 'plugin_unavailable') plugin = 'unavailable'
    else if (outcome !== 'unknown' && outcome !== 'tool_failed') plugin = 'ok'
    if (outcome === 'desktop_ok') desktop = 'ok'
    if (outcome === 'chrome_ok') chrome = 'ok'
    if (outcome === 'desktop_pipe_failed') desktop = 'unavailable'
    if (outcome === 'browser_host_unavailable') chrome = 'unavailable'
    if (outcome === 'denied' || outcome === 'blocked') restricted = true
  }
  const canCheck = !restricted && !pending && last !== 'active'
  return { desktop, chrome, plugin, last: pending || last, canCheck,
    canContinue: canCheck && chrome === 'unavailable' && desktop !== 'unavailable' && plugin === 'ok'
      && ['browser_host_unavailable', 'desktop_ok'].includes(last) }
}

// Retain the local routing hint and the shared decision in either order.
export function mergeMcpResolution(previous: Record<string, unknown> | undefined, incoming: Record<string, unknown>) {
  if (!previous) return incoming
  if (incoming.reason === 'resolved_elsewhere' && previous.action) {
    return { ...incoming, action: previous.action, sessionGranted: previous.sessionGranted, redacted: previous.redacted }
  }
  return previous.reason === 'resolved_elsewhere' ? { ...incoming, reason: previous.reason } : incoming
}

export function toolOutcome(event: any, status: string): string {
  const value = event.status ?? event.payload?.status
  if (event.is_error === true || event.payload?.is_error === true || value === 'failed' || value === 'error') return 'failed'
  return value === 'timeout' || value === 'unknown' ? value : status
}
