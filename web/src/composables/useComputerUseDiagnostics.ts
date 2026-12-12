import { reactive, watch, onScopeDispose } from 'vue'

function parseReport(raw: any) {
  if (!raw || typeof raw.generation !== 'string' || !/^[1-9]\d{0,19}$/.test(raw.generation)) return null
  const pick = (v: unknown, values: string[]) => typeof v === 'string' && values.includes(v) ? v : 'unknown'
  const version = (v: unknown) => typeof v === 'string' && /^v?\d{1,8}(\.\d{1,10}){1,3}$/.test(v) ? v : 'unknown'
  const plugin = pick(raw.plugin, ['ready', 'starting', 'disabled', 'missing', 'failed'])
  const last = pick(raw.last, ['desktop_pipe_failed', 'browser_host_unavailable', 'plugin_unavailable',
    'tool_failed', 'desktop_ok', 'chrome_ok', 'tool_ok', 'blocked', 'denied'])
  return {
    origin: pick(raw.origin, ['terminal', 'project', 'recovery']), generation: raw.generation as string,
    codex_version: version(raw.codex_version), home: pick(raw.home, ['match', 'different']),
    codex_home: pick(raw.codex_home, ['default', 'custom', 'inherited']),
    profile: pick(raw.profile, ['primary', 'additional']), plugin, plugin_version: version(raw.plugin_version),
    desktop: pick(raw.desktop, ['ok', 'unavailable']), chrome: pick(raw.chrome, ['ok', 'unavailable']), last,
    unpaired_results: Number.isSafeInteger(raw.unpaired_results) && raw.unpaired_results >= 0 ? Number(raw.unpaired_results) : 0,
    can_retry: raw.can_retry === true && raw.home !== 'different' && raw.origin !== 'recovery'
      && !['denied', 'blocked'].includes(last) && (plugin === 'failed' || (plugin === 'ready' && last === 'desktop_pipe_failed')),
  }
}

export function useComputerUseDiagnostics(options: {
  session: () => string
  scope: () => string
  connected?: () => boolean
  writable: () => boolean
  idle: () => boolean
  send: (data: Record<string, unknown>) => boolean
  open: (id: string) => void
}) {
  // Scoped to the session view, not the transient overflow menu. A hidden
  // menu must still consume the reply to an explicit creation request.
  let active: { request: string, source: string, retry: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const state = reactive({ report: null as ReturnType<typeof parseReport>, notice: '', pending: false, desktopBlocked: false })
  function reset() {
    clearTimeout(timer)
    active = undefined
    state.pending = false
    state.report = null
    state.notice = ''
  }
  watch(options.scope, () => {
    reset()
    state.desktopBlocked = false
  }, { flush: 'sync' })
  if (options.connected) watch(options.connected, connected => {
    if (connected) return
    const pending = active
    reset()
    if (pending) state.notice = pending.retry ? 'uncertain' : 'error'
  }, { flush: 'sync' })
  onScopeDispose(reset)
  function request(retry = false) {
    if (!options.writable() || state.pending || !options.session()) return
    const generation = state.report?.generation
    if (retry && (!state.report?.can_retry || !options.idle())) return
    reset()
    const source = options.session(), request = crypto.randomUUID()
    active = { source, request, retry }
    state.pending = true
    state.notice = retry ? 'creating' : 'checking'
    timer = setTimeout(() => {
      reset()
      state.notice = retry ? 'uncertain' : 'error'
    }, retry ? 50000 : 10000)
    if (!options.send({ type: retry ? 'computer_use_retry' : 'computer_use_check',
      session_id: source, request_id: request, ...(retry ? { generation } : {}) })) {
      reset()
      state.notice = 'error'
    }
  }
  function receive(event: any) {
    if (!active || active.request !== event.request_id || active.source !== options.session()) return
    if (active.retry) {
      if (event.type === 'session_created' && event.session_id && event.session_id !== active.source) {
        reset()
        state.notice = 'done'
        if (options.idle()) options.open(event.session_id)
      } else if (event.type === 'session_create_failed' || event.type === 'error') {
        reset()
        state.notice = event.reason === 'native_session_create_uncertain' ? 'uncertain'
          : event.resource === 'concurrent_sessions' ? 'quota' : 'retryFailed'
      }
    } else if (event.session_id === active.source && ['computer_use_report', 'error'].includes(event.type)) {
      reset()
      state.report = event.type === 'computer_use_report' ? parseReport(event.computer_use_report) : null
      if (!state.report) {
        state.notice = event.reason === 'runtime_not_attached' ? 'detached'
          : event.reason === 'daemon_offline' ? 'offline' : event.reason === 'busy' ? 'busy' : 'error'
      }
      // Keep the latest known failure across a timed-out check or creation.
      else state.desktopBlocked = state.report.desktop === 'unavailable'
        || ['desktop_pipe_failed', 'denied', 'blocked'].includes(state.report.last)
        || ['failed', 'missing', 'disabled', 'starting'].includes(state.report.plugin)
    }
  }
  return { state, request, receive }
}

export type ComputerUseDiagnostics = ReturnType<typeof useComputerUseDiagnostics>
