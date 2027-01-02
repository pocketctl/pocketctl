import { ref, watch } from 'vue'
import { getRelayOrigin, getRelayWs } from './useEnv'
import { isTokenExpired, useAuth } from './useAuth'
import { applyQuotaPayload, quotaStatus } from './useQuota'
import { personalDraftOwner, purgePersonalSessions } from '../services/sessionPrivacy'
import type { TeamEvent } from '../types/team'

export interface DaemonEvent {
  type: string
  receipt_version?: number
  evidence?: string
  session_id?: string
  text?: string
  snapshot?: string
  streaming?: boolean
  message_id?: string
  part_id?: string
  revision?: number
  event_id?: string
  previous_event_id?: string
  replace?: boolean
  call_id?: string
  tool?: string
  input?: any
  output?: string
  status?: string
  error?: string
  code?: string
  attempt?: number
  retry_at?: number
  auto?: boolean
  overflow?: boolean
  cost_usd?: number
  turns?: number
  title?: string
  cwd?: string
  source?: string
  exit_reason?: string
  last_activity_at?: string
  agent_id?: string
  subagent_desc?: string
  subagent_type?: string
  subagent_count?: number
  commands?: CommandItem[]
  command?: string
  receipt_status?: 'success' | 'failed' | 'unavailable'
  message?: string
  msg_id?: string
  reason?: string
  turn_id?: string
  source_turn_id?: string
  turn_status?: string
  turn_reason?: string
  turn_origin?: string
  turn_confidence?: string
  previous_turn_id?: string
  continuation_reason?: string
  actor_scope?: string
  flow_scope?: string
  content_class?: string
  classifier_version?: string
  retryable?: boolean
  resync?: boolean
  payload?: Record<string, unknown>
  team_session_id?: string
  subscribed?: boolean
  shared_high_water?: number
  protocol?: string
  event?: TeamEvent
}

export type InputMode = 'new_turn' | 'steer' | 'auto'

/** The only browser-originated command that carries user-provided turn input. */
export interface UserMessageCommand {
  daemon_id?: string
  request_id?: string
  invocation_id?: string
  retry_of_turn_id?: string
  type: 'user_message'
  session_id: string
  content: string
  msg_id: string
  input_mode?: InputMode
}

export interface TeamCollaborationSubscriptionCommand {
  type: 'team_collaboration_subscribe' | 'team_collaboration_unsubscribe'
  team_session_id: string
}

// CommandItem represents a slash command or skill available for autocompletion.
export interface CommandItem {
  id?: string
  display_path?: string
  unavailable?: string
  name: string
  source: 'builtin' | 'project' | 'user' | 'plugin' | 'pocketctl' | 'command' | 'skill' | string
  kind: 'command' | 'skill'
  description?: string
  arg_hint?: string
  namespace?: string
  template?: string
  hints?: string[]
  subtask?: boolean
  agent?: string
  model?: string
}

export interface DaemonInfo {
  daemon_id: string
  hostname: string
  agents: string[]
  online: boolean
  last_seen_at?: string
}

export type EventHandler = (event: DaemonEvent) => void

const ws = ref<WebSocket | null>(null)
const connected = ref(false)
const reconnecting = ref(false)
const handlers = new Set<EventHandler>()
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let admissionTimer: ReturnType<typeof setTimeout> | undefined
let reconnectAttempt = 0
let currentUrl = ''
let currentBaseUrl = ''
let pendingMessages: Record<string, unknown>[] = []
let hasOpened = false
// 连接流程进行中标志（含 connect 前的 token 刷新）。send 在此期间把消息 buffer 到
// pendingMessages，等 Relay 确认后 flush——否则 DashboardView 的 `connect(); send()` 在 async
// 刷新窗口内 ws.value 尚未就绪，list_sessions/list_daemons 请求会丢失。
// Automatic retry backoff is not an in-flight handshake. During backoff
// the user can retry immediately from either the list or the conversation.
const connecting = ref(false)
let connectionGeneration = 0

const { user, accessToken, doRefreshToken, logout } = useAuth()

// Daemon online tracking
const daemons = ref<Map<string, DaemonInfo>>(new Map())

// A socket ticket belongs to one account for its entire lifetime. Token refresh
// for that account can keep the socket, but logout/account switching cannot.
watch(() => user?.value?.id ?? null, () => {
  connectionGeneration++
  clearTimeout(admissionTimer)
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  const previous = ws.value
  ws.value = null
  if (previous) {
    previous.onopen = previous.onmessage = previous.onclose = previous.onerror = null
    previous.close()
  }
  connected.value = false
  reconnecting.value = false
  connecting.value = false
  reconnectAttempt = 0
  hasOpened = false
  pendingMessages = []
  quotaStatus.value = null
  daemons.value = new Map()
}, { flush: 'sync' })

function withWsQuery(base: string, params: Record<string, string>): string {
  try {
    const url = new URL(base)
    for (const key of ['token', 'ticket', 'api_key', 'type']) url.searchParams.delete(key)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return url.toString()
  } catch {
    const [path, rawQuery = ''] = base.split('?')
    const search = new URLSearchParams(rawQuery)
    for (const key of ['token', 'ticket', 'api_key', 'type']) search.delete(key)
    for (const [key, value] of Object.entries(params)) search.set(key, value)
    const query = search.toString()
    return query ? `${path}?${query}` : path
  }
}

async function requestWsTicket(token: string): Promise<string | null> {
  const origin = getRelayOrigin()
  const url = origin ? `${origin}/api/auth/ws-ticket` : '/api/auth/ws-ticket'
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'include',
    })
    if (!res.ok) return null
    const data = await res.json()
    return typeof data.ticket === 'string' ? data.ticket : null
  } catch {
    return null
  }
}

async function getRelayWsUrl(base = getRelayWs()): Promise<string> {
  const token = accessToken.value
  if (!token) return base
  const ticket = await requestWsTicket(token)
  if (!ticket) throw new Error('ws ticket request failed')
  return withWsQuery(base, { type: 'client', ticket, burst_retry: '1' })
}

/** 连接前确保 access token 未过期；缺失/过期则通过 HttpOnly refresh cookie 刷新。 */
async function ensureFreshToken(): Promise<boolean> {
  const token = accessToken.value
  if (!token) return await doRefreshToken()
  if (!isTokenExpired(token)) return true  // 仍有效
  return await doRefreshToken()
}

async function connect(url?: string) {
  if (connecting.value || (ws.value && ws.value.readyState === WebSocket.OPEN)) return
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer=null }
  connecting.value = true
  reconnecting.value = true
  const generation = connectionGeneration
  try {
    await ensureFreshToken()
    if (generation !== connectionGeneration) return
    currentBaseUrl = url || currentBaseUrl || getRelayWs()
    currentUrl = await getRelayWsUrl(currentBaseUrl)
    if (generation !== connectionGeneration) return
    ws.value = new WebSocket(currentUrl)
    const socket = ws.value
    let burstRetryMs = 0
    const current = () => generation === connectionGeneration && ws.value === socket
    // A transport upgrade can be immediately followed by 4029 or 4001.
    // Wait for a normal, authenticated reply supported even by older Relays
    // before issuing replay, showing protected details or enabling actions.
    socket.onopen = () => {
      if (!current()) return
      admissionTimer = setTimeout(() => {
        if (current() && !connected.value) socket.close()
      }, 10000)
      socket.send(JSON.stringify({ type: 'list_daemons' }))
    }
    const admit = () => {
      clearTimeout(admissionTimer)
      const restored = hasOpened
      hasOpened = true
      burstRetryMs = 0
      connected.value = true
      reconnecting.value = connecting.value = false
      reconnectAttempt = 0
      const locale = localStorage.getItem('pocketctl-locale') || 'zh'
      send(localeFrame(locale, true))
      const reads = pendingMessages
      pendingMessages = []
      for (const read of reads) {
        // The admission read already requested this snapshot.
        if (read.type !== 'list_daemons' || Object.keys(read).length > 1) send(read)
      }
      if (restored) handlers.forEach(h => h({ type: 'connection_restored' }))
    }
    socket.onmessage = (event) => {
      if (!current()) return
      try {
        const data = JSON.parse(event.data)
        // This pre-auth control frame cannot admit a socket. Never carry a
        // cooldown over to a different connection or account.
        if (!connected.value && data.type === 'disconnect' && data.reason === 'burst_rate_limit') {
          const ms = data.retry_after_ms
          if (data.retryable === true && Number.isSafeInteger(ms) && ms > 0 && ms <= 30000) burstRetryMs = ms
          return
        }
        if (!connected.value && socket.readyState === WebSocket.OPEN && (data.type === 'daemon_list' || data.type === 'quota_status' || data.type === 'auth_ok')) admit()
        // Handle daemon_status and daemon_list internally to track online state
        if (data.type === 'daemon_status') {
          handleDaemonStatus(data)
        }
        if (data.type === 'daemon_list' && data.daemons) {
          for (const d of data.daemons) {
            daemons.value.set(d.daemon_id, {
              daemon_id: d.daemon_id,
              hostname: d.hostname || d.daemon_alias || 'unknown',
              agents: d.agents || [],
              online: d.daemon_online || d.status === 'online',
              last_seen_at: d.last_seen_at,
            })
          }
        }
        if (data.type === 'quota_status') applyQuotaPayload(data)
        if (data.type === 'session_deleted' || data.type === 'session_access_revoked' ||
            (data.type === 'error' && !data.resync && !data.event_id && !data.message_id && !data.payload?.event_id &&
             !data.payload?.message_id && ['session_access_denied','session_access_revoked','access_revoked'].includes(data.code))) {
          if (data.session_id) void purgeSessionPage(new Set([data.session_id]),data.type === 'session_deleted')
          notifySessionListeners(data)
        } else if (data.type === 'auth_ok' || data.type?.startsWith('team_collaboration_')) {
          notifySessionListeners(data)
        } else handlers.forEach(h => h(data))
      } catch {}
    }
    socket.onclose = (ev: CloseEvent) => {
      if (!current()) return
      clearTimeout(admissionTimer)
      connected.value = false; connecting.value = false; reconnecting.value = true
      // 4001 = relay 拒绝 token（过期/吊销）：刷新后用新 token 重连，而非无脑重试
      // 撞同一个失效 token（那会触发 relay 端按 IP 递增封禁）。
      if (ev?.code === 4001) handleAuthRejected()
      else scheduleReconnect(ev?.code === 4029 && ev.reason === 'burst rate limit exceeded' ? burstRetryMs : 0)
    }
    socket.onerror = () => { if (current()) socket.close() }
  } catch {
    if (generation === connectionGeneration) {
      connecting.value = false
      // Ticket acquisition can fail while Relay is restarting, before a
      // WebSocket exists to schedule its own onclose retry.
      if (accessToken.value) scheduleReconnect()
    }
  }
}

function handleDaemonStatus(data: any) {
  const id = data.daemon_id
  if (!id) return
  const existing = daemons.value.get(id)
  if (data.status === 'online') {
    daemons.value.set(id, {
      daemon_id: id,
      hostname: data.hostname || existing?.hostname || 'unknown',
      agents: data.agents || existing?.agents || [],
      online: true,
    })
  } else if (data.status === 'offline') {
    daemons.value.set(id, {
      daemon_id: id,
      hostname: data.hostname || existing?.hostname || 'unknown',
      agents: existing?.agents || [],
      online: false,
      last_seen_at: data.last_seen_at || new Date().toISOString(),
    })
  }
}

function isDaemonOnline(daemonId?: string): boolean {
  if (!daemonId) return false
  return daemons.value.get(daemonId)?.online ?? false
}

function effectiveStatus(session: { status: string; daemon_id?: string }): string {
  if (session.daemon_id && !isDaemonOnline(session.daemon_id)) {
    return 'disconnected'
  }
  return session.status
}

function scheduleReconnect(burstRetryMs = 0) {
  if (reconnectTimer) return
  const backoff = Math.min(1000 * Math.pow(2, reconnectAttempt), 30000)
  // Keep normal backoff as a floor. Spread clients sharing a burst window
  // just past its end, instead of obtaining tickets doomed to be rejected.
  const delay = burstRetryMs ? Math.max(backoff, burstRetryMs + Math.floor(Math.random() * 250)) : backoff
  reconnectAttempt++
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(currentBaseUrl) }, delay)
}

/** relay 以 4001(invalid token) 关闭后的恢复：刷新 token，成功则用新 token 立即重连
 * （重置退避），失败则登出——避免持有永久失效的 refresh token 反复重试。 */
async function handleAuthRejected(): Promise<void> {
  const ok = await doRefreshToken()
  if (ok) {
    reconnectAttempt = 0
    connect(currentBaseUrl)
  } else {
    logout() // refresh 失败，清空登录态，等待用户重新登录
  }
}

// The view must opt in only once all receipt consumers understand v2.
export function localeFrame(locale: string, v2 = false) {
  return { type: 'set_locale', locale, ...(v2 ? { input_receipt_v2: true } : {}) }
}

const handshakeReads = new Set([
  'list_sessions', 'list_daemons', 'list_commands', 'list_invocations', 'list_session_agents',
  'replay', 'replay_subagent', 'session_meta', 'team_collaboration_subscribe',
  'team_collaboration_unsubscribe', 'session_adopt_status', 'set_locale',
])
export function canBufferDuringHandshake(data: Record<string, unknown>) {
  return handshakeReads.has(String(data.type))
}

function send(data: Record<string, unknown>): boolean {
  if (data.type === 'list_sessions' && !data.daemon_id) data = { ...data, watch_status: true }
  try {
    if (connected.value && ws.value && ws.value.readyState === WebSocket.OPEN) {
      ws.value.send(JSON.stringify(data))
      return true
    }
    if (!canBufferDuringHandshake(data)) return false
    // 连接流程进行中（含 connect 前的 token 刷新）或正在握手：buffer 到 Relay 确认后 flush
    if (connecting.value || (ws.value && ws.value.readyState === WebSocket.CONNECTING)) {
      pendingMessages.push(data)
      return true
    }
    return false // disconnected — caller should roll back optimistic UI
  } catch {
    return false
  }
}

/**
 * Typed user-input path. Keep the generic command sender for existing control
 * commands, but do not let the composer depend on an untyped `send(any)`.
 */
function sendUserMessage(data: Omit<UserMessageCommand, 'type'>): boolean {
  return send({ type: 'user_message', ...data })
}

function subscribeTeamSession(teamSessionID: string): boolean {
  return send({ type: 'team_collaboration_subscribe', team_session_id: teamSessionID } satisfies TeamCollaborationSubscriptionCommand)
}

function unsubscribeTeamSession(teamSessionID: string): boolean {
  return send({ type: 'team_collaboration_unsubscribe', team_session_id: teamSessionID } satisfies TeamCollaborationSubscriptionCommand)
}

function reportLocale() {
  const locale = localStorage.getItem('pocketctl-locale') || 'zh'
  send(localeFrame(locale, true))
}

// Watch locale changes and re-report to relay
if (typeof window !== 'undefined') {
  window.addEventListener('pocketctl-locale-change', ((e: CustomEvent) => {
    send(localeFrame(e.detail.locale, true))
  }) as EventListener)
}

function onEvent(typeOrHandler: string | EventHandler, maybeHandler?: EventHandler) {
  if (typeof typeOrHandler === 'function') {
    handlers.add(typeOrHandler)
    return () => handlers.delete(typeOrHandler)
  }
  if (maybeHandler) {
    const wrapped: EventHandler = (data: any) => {
      if (data.type === typeOrHandler) maybeHandler(data)
    }
    handlers.add(wrapped)
    return () => handlers.delete(wrapped)
  }
  throw new Error('onEvent requires a handler function or (type, handler)')
}

// A broken notification listener must not block another listener's deletion
// or revocation. Report once per listener without logging payloads or errors.
const warnedListeners = new WeakSet<EventHandler>()
function notifySessionListeners(event: DaemonEvent) {
  for (const handler of handlers) {
    try { handler(event) } catch {
      if (!warnedListeners.has(handler)) {
        warnedListeners.add(handler)
        console.warn('A session notification listener failed')
      }
    }
  }
}

export function useWebSocket() {
  return { ws, connected, reconnecting, connecting, daemons, isDaemonOnline, effectiveStatus, connect, send, sendUserMessage, subscribeTeamSession, unsubscribeTeamSession, onEvent, reportLocale }
}
/** Authoritative REST deletion reconciliation uses the same idempotent client
 * invalidation path as live delivery; it is never persisted or sent upstream. */
export function deliverReconciledSessionDeletion(sessionId:string){
  return deliverReconciledSessionDeletions(new Set([sessionId]))
}

export function deliverReconciledSessionDeletions(ids: Set<string>) {
  const cleanup = purgeSessionPage(ids,true)
  for (const session_id of ids) {
    notifySessionListeners({type:'session_deleted',session_id,reason:'deletion_reconciliation'})
  }
  return cleanup
}

// A list-only tab may be the only one to receive a deletion. Other tabs
// must also clear their in-memory editor, stop target and receipt journal.
let privacyChannel: BroadcastChannel | undefined
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    privacyChannel = new BroadcastChannel('pocketctl-personal-session-removal')
    privacyChannel.onmessage = ({data}) => {
      if (!data?.owner || data.owner !== personalDraftOwner(user?.value?.id) ||
          !Array.isArray(data.ids) || !data.ids.every((id: unknown) => typeof id === 'string' && id)) return
      const ids = new Set<string>(data.ids)
      void purgeSessionPage(ids,data.deleted,false)
      for (const session_id of ids) {
        notifySessionListeners({type:data.deleted ? 'session_deleted' : 'session_access_revoked',session_id})
      }
    }
  } catch { /* IndexedDB still fences writes when tab messaging is unavailable. */ }
}

function purgeSessionPage(ids: Set<string>, deleted: boolean, broadcast = true) {
  if (!ids.size) return
  const owner = personalDraftOwner(user?.value?.id)
  if (!owner) return
  const cleanup = purgePersonalSessions(owner,ids,daemons.value.keys())
  if (broadcast) {
    try { privacyChannel?.postMessage({owner,ids:[...ids],deleted}) } catch { /* Tab closing. */ }
  }
  return cleanup.catch(() => console.warn('Personal session cleanup incomplete'))
}
