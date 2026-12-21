import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, type Ref } from 'vue'

import {
  appendTeamMessage,
  findTeamMessage,
  markTeamRead,
  TeamApiError,
  controlTeamRun,
  createTeamRun,
  getTeamContext,
  getTeamCapabilities,
  getTeamSession,
  getTeamTask,
  listTeamEvents,
  listTeamCalls,
  listTeamRuns,
  setTeamSessionAgentBinding,
  supplementTeamRun,
} from '../services/teamClient'
import type { TeamCallSummary, TeamCapabilities, TeamContextSnapshot, TeamEvent, TeamMessageTargetMode, TeamRun, TeamSession, TeamTask } from '../types/team'
import { matchesTeamHistory, participantVersion, RecentTeamHistory, type TeamHistoryWindow } from '../utils/teamHistoryWindow'
import { sameTeamSnapshot } from '../utils/teamSnapshot'
import { useAuth } from './useAuth'
import { getRelayOrigin } from './useEnv'
import { teamOutbox,TeamContinuousCursor,type TeamOutboxMessage } from '../services/teamOutbox'
import { useTeamDraft } from './useTeamDraft'
import { useWebSocket } from './useWebSocket'
import { useLocale } from './useLocale'
import { teamDeliveryCache, deliveryCacheScope } from '../services/teamDeliveryCache'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '共享会话请求失败'
}

// The history is in sequence order. WebSocket replays and a matching HTTP
// receipt need neither a full ID map nor a replacement of the shallow snapshot.
function isReplay(history: readonly TeamEvent[], event: TeamEvent): boolean {
  let lo = 0, hi = history.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (history[mid].event_seq < event.event_seq) lo = mid + 1
    else hi = mid
  }
  return history[lo]?.id === event.id && sameTeamSnapshot(history[lo], event)
}

type HistoryPage = Awaited<ReturnType<typeof listTeamEvents>>
function certifiedPage(page: HistoryPage, room: string, after: number): page is HistoryPage & {
  shared_high_water: number; completed_through: number; retained_after_seq: number
} {
  const { shared_high_water: high, completed_through: through, retained_after_seq: floor, reset_required: reset } = page
  if (high === undefined || through === undefined || floor === undefined ||
      !Number.isSafeInteger(high) || !Number.isSafeInteger(through) || !Number.isSafeInteger(floor) ||
      floor < 0 || through < floor || through > high || reset !== (after < floor || after > high)) return false
  const start = reset ? floor : after
  if (through < start || (page.next_cursor === null ? through !== high : through !== page.next_cursor || through <= start)) return false
  return page.events.every(row => row.team_session_id === room && Number.isSafeInteger(row.event_seq)
    && row.event_seq > start && row.event_seq <= through)
}

export function useTeamSession(teamID: Readonly<Ref<string>>, sessionID: Readonly<Ref<string>>) {
  const { t } = useLocale()
  const {user}=useAuth()
  const accountScope=computed(()=>JSON.stringify([getRelayOrigin(),user.value?.id??null,teamID.value,sessionID.value]))
  const pendingMessages=ref<TeamOutboxMessage[]>([])
  const continuous=new TeamContinuousCursor()
  const contiguousEventSeq=ref(0)
  const newReadPosition = () => ({ observed: 0, acknowledged: 0, busy: false, nextWrite: 0 })
  let readPosition = newReadPosition()
  let syncPromise:Promise<void>|undefined
  const recentHistory = new RecentTeamHistory()
  let confirmed: TeamHistoryWindow | undefined
  let historyScope = ''
  // A verified tail can receive and send while loading still protects the scroll anchor.
  const deliveryReady = ref(false)
  const outboxReady = ref(false)
  let retainedAfter = 0
  let sharedHighWater = 0
  const tailIds = new Set<string>()
  let flushing = false
  let outboxRead = 0
  const session = ref<TeamSession | null>(null)
  // Immutable snapshots: consumers replace the array, never mutate historical rows.
  const events = shallowRef<TeamEvent[]>([])
  const calls = shallowRef<TeamCallSummary[]>([])
  const context = ref<TeamContextSnapshot | null>(null)
  const runContext = ref<TeamContextSnapshot | null>(null)
  const runs = ref<TeamRun[]>([])
  const task = ref<TeamTask | null>(null)
  const capabilities = ref<TeamCapabilities | null>(null)
  const loading = ref(false)
  const sending = ref(false)
  const runBusy = ref(false)
  // A successful poll only resolves its own transport failure. In particular,
  // it must not dismiss an operation error or an unconfirmed send.
  type ReadSource = 'history' | 'calls' | 'session'
  const readFailures = reactive(new Map<ReadSource, string>())
  const operationError = ref('')
  // Any receipt (append, lookup, socket or history) removes the matching outbox row.
  // Keep the error on that row so confirmation cannot dismiss another request's failure.
  const outboxError = computed(() => deliveryReady.value
    ? pendingMessages.value.find(row => row.error)?.error
    : undefined)
  const error = computed({
    get: () => operationError.value || outboxError.value || readFailures.values().next().value || '',
    set: (value: string) => { operationError.value = value },
  })
  function reportRead(source: ReadSource, failure: unknown) {
    if (failure instanceof TeamApiError && failure.status === 0) {
      readFailures.set(source, failure.message)
      return
    }
    authorityFailure(failure)
    error.value = errorMessage(failure)
  }
  const runError = ref('')
  const accessRevoked = ref(false)
  const { draft, mentions, referenceID, clearDraft } = useTeamDraft(accountScope, computed(() =>
    !!user.value && !accessRevoked.value && !!session.value && authorizedRoom(session.value)))
  const subscribed = ref(false)
  const { connect, connected, onEvent, subscribeTeamSession, unsubscribeTeamSession } = useWebSocket()
  let generation = 0
  let callRefreshing = false
  let callDirty = false
  let nextCallAt = 0
  let callPollAt = 0
  let disposers: Array<() => void> = []
  let runPollTimer: ReturnType<typeof setTimeout> | undefined
  let runEventTimer: ReturnType<typeof setTimeout> | undefined
  let runRefresh: Promise<void> | undefined
  let runDirty = false
  let nextRunEventAt = 0
  let runMutation = 0
  let disposed = false
  let sessionPollTimer: ReturnType<typeof setTimeout> | undefined
  let callPollTimer: ReturnType<typeof setTimeout> | undefined

  const callableBindings = computed(() => session.value?.agent_bindings.filter(binding => binding.state === 'active' && binding.availability === 'online') ?? [])
  const latestRun = computed(() => runs.value[0] ?? null)
  // Only an acknowledged live subscription can replace frequent HTTP reads.
  // Keep two normal checks after any change and keep polling active work quickly.
  const quietChecks = ref(0)
  const canBackOff = computed(() => subscribed.value && connected.value && deliveryReady.value
    && !accessRevoked.value && !loading.value && !sending.value && !runBusy.value
    && !pendingMessages.value.length && !session.value?.agent_bindings.some(binding => binding.active_call)
    && !calls.value.some(call => ['pending', 'dispatched', 'accepted'].includes(call.state))
    && (!latestRun.value || ['completed','failed','cancelled'].includes(latestRun.value.state)))
  const idlePolling = computed(() => canBackOff.value && quietChecks.value >= 2)
  function resumePolling() { quietChecks.value = 0 }
  function becameVisible() { if (document.visibilityState === 'visible') resumePolling() }
  watch([events, session, calls, runs, canBackOff], resumePolling, {flush:'sync'})
  watch(idlePolling, (idle, wasIdle) => {
    if (!wasIdle || idle || disposed || !deliveryReady.value || accessRevoked.value) return
    if (sessionPollTimer) scheduleSessionPoll(0)
    wakeCalls()
  })
  const autorunEnabled = computed(() => session.value?.current_user_role !== 'viewer' && capabilities.value?.autorun === true && capabilities.value.writes_enabled === true)
  const readOnlyReason = computed(() => {
    if (session.value?.current_user_role === 'viewer') return t('team.viewer_read_only')
    if (accessRevoked.value) return '你已无权访问此共享会话'
    if (!session.value) return '共享会话尚未加载'
    if (session.value.state === 'paused') return '共享会话已暂停'
    if (session.value.state !== 'active') return '共享会话为只读状态'
    if (!capabilities.value?.collaboration || capabilities.value.writes_enabled !== true) return '团队写入暂不可用'
    return ''
  })
  const canSend = computed(() => deliveryReady.value && outboxReady.value && !sending.value && !readOnlyReason.value)

  function mergeEvents(nextEvents: TeamEvent[], advance = true): void {
    // A stale socket delivery or append receipt cannot restore an expired row.
    nextEvents = nextEvents.filter(event => (!event.team_session_id || event.team_session_id === sessionID.value)
      && Number.isSafeInteger(event.event_seq) && event.event_seq > retainedAfter)
    if (!nextEvents.length) return
    const last = events.value.at(-1)?.event_seq ?? 0
    const append = nextEvents.every((event, i) => event.event_seq > (i ? nextEvents[i - 1].event_seq : last))
    for (const event of nextEvents) {
      if (advance) contiguousEventSeq.value = continuous.receive(event.event_seq)
      if(event.request_id && event.author_user_id===user.value?.id){
        const pending=pendingMessages.value.find(p=>p.request_id===event.request_id)
        if(pending){pendingMessages.value=pendingMessages.value.filter(p=>p.key!==pending.key);void teamOutbox.remove(pending.key).catch(()=>{})}
      }
    }
    if (advance && deliveryReady.value && nextEvents.some(event => event.event_seq > last && (
      event.call_id || event.kind === 'run' || (event.kind === 'member_message' && event.target_mode !== 'discussion')
    ))) wakeCalls()
    if (append) events.value = events.value.concat(nextEvents)
    else if (!nextEvents.every(event => isReplay(events.value, event))) {
      const byID = new Map(events.value.map(event => [event.id, event]))
      for (const event of nextEvents) byID.set(event.id, event)
      events.value = [...byID.values()].sort((left, right) => left.event_seq - right.event_seq)
    }
  }

  function hasHistoryGap(): boolean {
    return Math.max(sharedHighWater, events.value.at(-1)?.event_seq ?? 0) > contiguousEventSeq.value
  }

  async function catchUp(afterSequence = contiguousEventSeq.value, saved?: TeamHistoryWindow, latest = 0, onVerified?: () => void): Promise<void> {
    if (syncPromise) return syncPromise
    const beforeSync = contiguousEventSeq.value, fillingGap = hasHistoryGap()
    const currentGeneration = generation, room = sessionID.value
    const current = () => currentGeneration === generation && room === sessionID.value && !accessRevoked.value
    const run = async () => {
      let cursor: number | null = saved?.through ?? Math.min(afterSequence, confirmed?.through ?? afterSequence)
      if (!saved && cursor === 0 && latest > 100) {
        // Expose the recent conversation while its older pages load. A tail alone
        // cannot advance the contiguous read receipt or the saved history cursor.
        const tail = await listTeamEvents(room, latest - 40, 40)
        if (!current()) return
        if (certifiedPage(tail, room, latest - 40) && !tail.reset_required) {
          sharedHighWater = tail.shared_high_water
          retainedAfter = tail.retained_after_seq
          cursor = retainedAfter
          continuous.reset(retainedAfter)
          contiguousEventSeq.value = retainedAfter
          for (const event of tail.events) tailIds.add(event.id)
          mergeEvents(tail.events, false)
          onVerified?.()
        }
      }
      do {
        let before: number = cursor
        const page: Awaited<ReturnType<typeof listTeamEvents>> = saved ? await listTeamEvents(room, cursor, 100, saved.after) : await listTeamEvents(room, cursor, 100)
        if (!current()) return
        const floor = page.retained_after_seq ?? 0
        const through = page.completed_through
        const certified = certifiedPage(page, room, cursor)
        if (!certified && (page.shared_high_water !== undefined || through !== undefined ||
            page.retained_after_seq !== undefined || page.reset_required !== undefined)) {
          throw new Error('消息历史范围无效，请重试同步')
        }
        if (saved) {
          const retained = saved.rows.filter(row => row.event_seq > floor)
          const valid = certified && !page.reset_required && through! >= saved.through && await matchesTeamHistory(retained, page.window_version)
          if (!current()) return
          if (valid) {
            confirmed = { ...saved, after: floor, rows: retained }
            continuous.reset(saved.through)
            contiguousEventSeq.value = saved.through
            mergeEvents(retained)
          } else if (!page.reset_required || !certified) {
            recentHistory.delete(historyScope)
            saved = undefined
            cursor = 0
            continue
          }
          saved = undefined
        }
        if (certified) {
          retainedAfter = page.reset_required ? floor : Math.max(retainedAfter, floor)
          sharedHighWater = page.reset_required && cursor > page.shared_high_water
            ? page.shared_high_water : Math.max(sharedHighWater, page.shared_high_water)
        }
        if (page.reset_required) {
          // A retention change can race newer live rows. Keep only deliveries
          // beyond this response's snapshot, unless the server rewound the room.
          events.value = cursor < floor ? events.value.filter(row => row.event_seq > page.shared_high_water!) : []
          tailIds.clear()
          recentHistory.delete(historyScope)
          readPosition = newReadPosition()
          continuous.reset(floor)
          contiguousEventSeq.value = floor
          before = floor
          if (confirmed) confirmed = { ...confirmed, after: floor, through: floor, rows: [] }
        } else if (floor > 0 && (events.value[0]?.event_seq ?? Infinity) <= floor) {
          events.value = events.value.filter(row => row.event_seq > floor)
        }
        for (const event of page.events) tailIds.delete(event.id)
        if (page.next_cursor === null && tailIds.size) {
          events.value = events.value.filter(row => !tailIds.has(row.id))
          tailIds.clear()
        }
        // Catch-up can be the only source of a Run change after a gap.
        // Older history is already covered by the initial Run snapshot.
        const seenThrough = Math.max(latest, contiguousEventSeq.value)
        if (page.events.some(row => row.event_seq > seenThrough && changesRun(row))) requestRunRefresh()
        mergeEvents(page.events)
        if (through !== undefined) contiguousEventSeq.value = continuous.completed(through)
        if (confirmed) {
          if (!certified || before > Math.max(confirmed.through, floor) ||
              page.events.some(row => row.team_session_id !== room || !/^[0-9a-f]{32}$/.test(row.history_token ?? ''))) {
            confirmed = undefined
          } else {
            if (confirmed.after < floor) {
              confirmed.after = floor
              confirmed.rows = confirmed.rows.filter(row => row.event_seq > floor)
            }
            confirmed.rows.push(...page.events.filter(row => row.event_seq > confirmed!.through))
            confirmed.through = Math.max(confirmed.through, through!)
            if (confirmed.rows.length > 2000) confirmed = undefined
          }
        }
        if (certified && !deliveryReady.value) onVerified?.()
        cursor = page.next_cursor
        if (cursor !== null && cursor <= before) throw new Error('消息历史未推进，请重试同步')
      } while (cursor !== null)
    }
    const work = run()
    syncPromise = work
    try {
      await work
      if (current()) readFailures.delete('history')
      // One immediate follow-up can cover a gap opened during the read. If
      // the server cannot certify any progress, let the regular poll retry.
      if (current() && hasHistoryGap() && (!fillingGap || contiguousEventSeq.value > beforeSync)) {
        queueMicrotask(() => { if (current()) void catchUp().catch(() => {}) })
      }
    } catch (failure) {
      if (current()) reportRead('history', failure)
      throw failure
    } finally {
      if (syncPromise === work) syncPromise = undefined
    }
  }

  function resetHistory() {
    readFailures.clear()
    confirmed = undefined
    deliveryReady.value = outboxReady.value = false
    flushing = sending.value = false
    retainedAfter = sharedHighWater = 0
    tailIds.clear()
    readPosition = newReadPosition()
    continuous.reset()
    contiguousEventSeq.value = 0
    syncPromise = undefined
  }

  function revokeAccess() {
    clearDraft()
    recentHistory.delete(accountScope.value)
    resetHistory()
    void teamDeliveryCache.purge(deliveryCacheScope(user.value?.id || 0, getRelayOrigin()), { session: sessionID.value }).catch(() => {})
    void teamOutbox.blockScope(accountScope.value).catch(() => {})
    generation++
    pendingMessages.value = []; calls.value = []; events.value = []; session.value = null; context.value = null
    capabilities.value = null; runs.value = []; runContext.value = null; task.value = null
    clearCallPoll(); clearSessionPoll(); resetRunRefresh()
    accessRevoked.value = true; subscribed.value = false; loading.value = false
    unsubscribeTeamSession(sessionID.value)
  }
  function authorityFailure(failure:unknown){if(failure instanceof TeamApiError && [401,403,404].includes(failure.status)){revokeAccess();return true}return false}
  async function restoreOutbox(reconcile = true){
    const scope = accountScope.value, g = generation, read = ++outboxRead
    if (!user.value) return
    const previous = new Set(pendingMessages.value.map(row => row.key))
    const rows = await teamOutbox.list(scope)
    if (scope !== accountScope.value || g !== generation || read !== outboxRead) return
    const added = pendingMessages.value.filter(row => !previous.has(row.key))
    // The initial IndexedDB read can settle after a WS or history receipt.
    const received = new Set(rows.length ? events.value.filter(event =>
      event.author_user_id === user.value?.id && event.request_id).map(event => event.request_id) : [])
    const pending = rows.filter(row => {
      if (!received.has(row.request_id)) return !added.some(item => item.key === row.key)
      void teamOutbox.remove(row.key).catch(() => {})
      return false
    })
    pendingMessages.value = pending.map(row => row.state === 'sending' ? { ...row, state: 'unknown' } : row)
    pendingMessages.value.push(...added)
    outboxReady.value = true
    if (reconcile && deliveryReady.value) await reconcileUnknown()
  }
  async function reconcileUnknown() {
    for (const row of pendingMessages.value) if (row.state === 'unknown') await reconcileMessage(row.request_id)
  }
  async function reconcileMessage(request:string):Promise<boolean>{
    const row=pendingMessages.value.find(p=>p.request_id===request)
    if(!row||row.scope!==accountScope.value||accessRevoked.value||!deliveryReady.value)return false
    const g=generation
    let authorized=false
    try{
      const snapshot = await getTeamSession(row.session_id)
      if (g !== generation || row.scope !== accountScope.value) return false
      if (!authorizedRoom(snapshot)) { revokeAccess(); return false }
      authorized = true
      const result=await findTeamMessage(row.session_id,row.request_id)
      if(g!==generation||row.scope!==accountScope.value)return false
      mergeEvents([result.event]);pendingMessages.value=pendingMessages.value.filter(p=>p.key!==row.key);await teamOutbox.remove(row.key);return true
    } catch (failure) {
      if (g !== generation || row.scope !== accountScope.value) return false
      if (!authorized && authorityFailure(failure)) {
        error.value = errorMessage(failure)
        return false
      }
      // A receipt or another lookup may already have resolved this attempt.
      if (!pendingMessages.value.includes(row) || row.state !== 'unknown') return false
      row.error = errorMessage(failure)
      if (authorized && failure instanceof TeamApiError && failure.status === 404) {
        row.state = 'failed'
        await teamOutbox.put({ ...row })
      }
      return false
    }
  }
  async function flushOutbox(){
    if (!pendingMessages.value.some(row => row.state === 'queued')) return
    if (flushing || !deliveryReady.value || readOnlyReason.value || !connected.value || navigator.onLine === false || !user.value) return
    flushing=true
    let madeProgress=false
    const g=generation,scope=accountScope.value
    try{
      // Reauthorize after reconnect before even the first persisted send.
      let authorizedSession = await getTeamSession(sessionID.value)
      for(const row of [...pendingMessages.value]){
        if (g !== generation || scope !== accountScope.value || readOnlyReason.value || !connected.value) break
        if (!authorizedRoom(authorizedSession)) { revokeAccess(); break }
        if (authorizedSession.state !== 'active' || authorizedSession.current_user_role === 'viewer') {
          session.value = authorizedSession
          break
        }
        if (row.state === 'failed' && authorizedSession.round_budget !== undefined && authorizedSession.rounds_used === authorizedSession.round_budget) continue
        if(row.state!=='queued')break
        row.state='sending';await teamOutbox.put({...row})
        if (g !== generation || scope !== accountScope.value || accessRevoked.value) break
        if (!pendingMessages.value.some(p => p.key === row.key)) continue
        try{
          const result=await appendTeamMessage(row.session_id,{requestID:row.request_id,content:row.content,targetMode:row.target_mode,targetOfferIDs:row.target_offer_ids,referenceEventID:row.reference_event_id,...(row.target_mode === 'readonly_offer' ? {contextVersion:row.context_version} : {})})
          if(g!==generation||scope!==accountScope.value)break
          mergeEvents([result.event]);pendingMessages.value=pendingMessages.value.filter(p=>p.key!==row.key);await teamOutbox.remove(row.key);madeProgress=true
        }catch(failure){
          if (g !== generation || scope !== accountScope.value) break
          if (failure instanceof TeamApiError && [401,403].includes(failure.status)) { revokeAccess(); break }
          if(!pendingMessages.value.some(p=>p.key===row.key))continue
          row.state=failure instanceof TeamApiError && failure.status>=400 && failure.status<500 ? 'failed':'unknown'
          row.error=errorMessage(failure);await teamOutbox.put({...row})
          if (failure instanceof TeamApiError && failure.code === 'budget_exhausted') {
            authorizedSession = await getTeamSession(sessionID.value)
            continue
          }
          break // preserve queue order until the preceding result is resolved
        }
      }
    } catch (failure) {
      if (g === generation) { authorityFailure(failure); error.value = errorMessage(failure) }
    } finally {
      if (g === generation) {
        flushing = false
        if (madeProgress && pendingMessages.value[0]?.state === 'queued' && connected.value && !accessRevoked.value) queueMicrotask(() => void flushOutbox())
      }
    }
  }
  async function cancelFailedQuestion(request:string) {
    const row = pendingMessages.value.find(message => message.request_id === request)
    const scope = accountScope.value
    if (!row || row.scope !== scope || row.target_mode !== 'readonly_offer' || row.state !== 'failed' || accessRevoked.value) return
    pendingMessages.value = pendingMessages.value.filter(message => message.key !== row.key)
    try {
      await teamOutbox.remove(row.key)
      if (scope === accountScope.value) await flushOutbox()
    } catch (failure) {
      if (scope === accountScope.value) { error.value = errorMessage(failure); await restoreOutbox() }
    }
  }
  async function retryMessage(request:string){
    const row=pendingMessages.value.find(p=>p.request_id===request)
    if(!row||row.scope!==accountScope.value||accessRevoked.value)return
    if(row.state==='unknown'){if(await reconcileMessage(request))return;if(row.state==='unknown')return}
    if(!pendingMessages.value.includes(row))return
    await getTeamSession(row.session_id)
    if(!pendingMessages.value.includes(row) || row.scope!==accountScope.value || accessRevoked.value)return
    row.state='queued';await teamOutbox.put({...row});await flushOutbox()
  }
  async function markRead(): Promise<void> {
    const position = readPosition, room = sessionID.value, scope = accountScope.value
    if (disposed || capabilities.value?.reads_enabled !== true || accessRevoked.value || contiguousEventSeq.value <= retainedAfter ||
        document.visibilityState !== 'visible' || contiguousEventSeq.value <= position.acknowledged) return
    // Capture only positions actually observed at the bottom, never the cursor
    // at the end of the delay (which may include unseen messages).
    position.observed = Math.max(position.observed, contiguousEventSeq.value)
    if (position.busy) return
    position.busy = true
    try {
      while (position.observed > position.acknowledged) {
        const delay = position.nextWrite - Date.now()
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, Math.min(delay, 200)))
        if (position !== readPosition || disposed || accessRevoked.value || scope !== accountScope.value) return
        const through = position.observed
        position.nextWrite = Date.now() + 200
        try {
          await markTeamRead(room, through)
          position.acknowledged = through
        } catch (failure) {
          if (position.observed === through) throw failure
        }
      }
    } finally { position.busy = false }
  }

  function clearSessionPoll(): void {
    if (sessionPollTimer) clearTimeout(sessionPollTimer)
    sessionPollTimer = undefined
  }

  function scheduleSessionPoll(delay = idlePolling.value ? 15_000 : 5_000): void {
    clearSessionPoll()
    if (disposed || accessRevoked.value) return
    const currentGeneration = generation
    const currentSessionID = sessionID.value
    sessionPollTimer = setTimeout(async () => {
      sessionPollTimer = undefined
      try {
        const before = session.value
        const nextSession = await getTeamSession(currentSessionID)
        if (disposed || accessRevoked.value || currentGeneration !== generation) return
        if (!authorizedRoom(nextSession)) { revokeAccess(); return }
        // A sidebar mutation or another participant can change metadata without
        // appending a discussion event. Do not overwrite a newer local mutation.
        if (!session.value || (nextSession.revision >= session.value.revision && !sameTeamSnapshot(session.value, nextSession))) {
          session.value = nextSession
          if (nextSession.agent_bindings.some(binding => binding.active_call)) wakeCalls()
        }
        if (!subscribed.value || readFailures.has('history') || hasHistoryGap() || nextSession.latest_event_seq > contiguousEventSeq.value) {
          resumePolling()
          // catchUp reports history errors separately from the metadata poll.
          await catchUp().catch(() => {})
        } else if (canBackOff.value && session.value === before && nextSession.revision === before?.revision) {
          quietChecks.value = Math.min(quietChecks.value + 1, 2)
        }
        if (disposed || accessRevoked.value || currentGeneration !== generation) return
        if ((context.value?.version ?? 0) !== session.value.current_context_version) {
          const nextContext = await getTeamContext(currentSessionID)
          if (!disposed && !accessRevoked.value && currentGeneration === generation
            && nextContext?.version === session.value?.current_context_version) context.value = nextContext
        }
        if (!disposed && !accessRevoked.value && currentGeneration === generation) readFailures.delete('session')
      } catch (failure) {
        if (!disposed && !accessRevoked.value && currentGeneration === generation) { resumePolling(); reportRead('session', failure) }
      } finally {
        if (currentGeneration === generation) scheduleSessionPoll()
      }
    }, delay)
  }

  const callInterval = 1_500
  function clearCallPoll(): void {
    clearTimeout(callPollTimer)
    callPollTimer = undefined
    callDirty = callRefreshing = false
    nextCallAt = callPollAt = 0
  }

  function scheduleCalls(delay: number): void {
    const at = Date.now() + delay
    if (callPollTimer && at >= callPollAt) return
    clearTimeout(callPollTimer)
    callPollAt = at
    callPollTimer = setTimeout(() => { void refreshCalls() }, delay)
  }

  function wakeCalls(): void {
    if (disposed || accessRevoked.value || !deliveryReady.value) return
    if (callRefreshing) { callDirty = true; return }
    scheduleCalls(Math.max(0, nextCallAt - Date.now()))
  }

  async function refreshCalls(): Promise<void> {
    if (disposed || accessRevoked.value || callRefreshing) return
    clearTimeout(callPollTimer)
    callPollTimer = undefined
    callRefreshing = true
    callDirty = false
    nextCallAt = Date.now() + callInterval
    const g = generation, room = sessionID.value
    const current = () => !disposed && !accessRevoked.value && g === generation && room === sessionID.value
    let active = true
    try {
      const next = await listTeamCalls(room)
      if (!current()) return
      readFailures.delete('calls')
      active = next.some(call => ['pending', 'dispatched', 'accepted'].includes(call.state))
      if (sameTeamSnapshot(calls.value, next)) return
      const previousStates = new Map(calls.value.map(call => [call.id, call.state]))
      calls.value = next
      // Native bindings may appear asynchronously. Foreign owners' IDs stay hidden.
      if (next.some(call => call.state !== 'pending' && previousStates.get(call.id) !== call.state &&
        session.value?.agent_bindings.some(binding => binding.offer_id === call.offer_id && !binding.native_session_id))) {
        const updated = await getTeamSession(room)
        if (!current()) return
        if (!authorizedRoom(updated)) { revokeAccess(); return }
        if ((!session.value || updated.revision >= session.value.revision) &&
          !sameTeamSnapshot(session.value, updated)) session.value = updated
      }
    } catch (failure) {
      if (current()) reportRead('calls', failure)
    } finally {
      if (current()) {
        callRefreshing = false
        // Retain a bounded fallback for a missed frame or a late reconciliation.
        scheduleCalls(callDirty ? Math.max(0, nextCallAt - Date.now()) : active ? callInterval : idlePolling.value ? 20_000 : 8_000)
      }
    }
  }

  function resetRunRefresh(): void {
    clearTimeout(runPollTimer)
    clearTimeout(runEventTimer)
    runPollTimer = runEventTimer = undefined
    runRefresh = undefined
    runDirty = false
    nextRunEventAt = 0
    runBusy.value = false
  }

  function changesRun(event: TeamEvent): boolean {
    if (event.kind === 'run') return true
    // A supplement is saved as a normal member message, without a Run frame.
    const current = latestRun.value
    return event.kind === 'member_message' && (current?.state === 'waiting_input'
      || (current?.state === 'blocked' && current.terminal_reason === 'no_progress'))
  }

  function requestRunRefresh(): void {
    if (disposed || accessRevoked.value || runEventTimer) return
    const wait = nextRunEventAt - Date.now()
    const fire = () => {
      nextRunEventAt = Date.now() + 250
      void refreshRuns()
    }
    if (wait <= 0) fire()
    else runEventTimer = setTimeout(fire, wait)
  }

  function scheduleRunPoll(): void {
    clearTimeout(runPollTimer)
    const current = latestRun.value
    if (disposed || accessRevoked.value || !current || ['completed','failed','cancelled'].includes(current.state)) return
    if (['ready', 'running'].includes(current.state) || current.stop_requested) {
      runPollTimer = setTimeout(() => { void refreshRuns() }, 1_500)
    }
  }

  function refreshRuns(): Promise<void> {
    if (disposed || accessRevoked.value) return Promise.resolve()
    clearTimeout(runPollTimer)
    clearTimeout(runEventTimer)
    runEventTimer = undefined
    if (runRefresh) {
      runDirty = true
      return runRefresh
    }
    const currentGeneration = generation, room = sessionID.value, mutation = runMutation
    const current = () => !disposed && !accessRevoked.value && generation === currentGeneration && room === sessionID.value
    const refresh = async () => {
      try {
        const nextRuns = await listTeamRuns(room)
        if (!current() || mutation !== runMutation) return
        if (!sameTeamSnapshot(runs.value, nextRuns)) runs.value = nextRuns
        const run = nextRuns[0]
        if (!run || run.context_version === 0) runContext.value = null
        else if (context.value?.version === run.context_version) runContext.value = context.value
        else if (runContext.value?.version !== run.context_version) {
          const frozen = await getTeamContext(room, run.context_version)
          if (current() && mutation === runMutation) runContext.value = frozen
        }
      } catch (failure) {
        if (current() && mutation === runMutation) runError.value = errorMessage(failure)
      }
    }
    runRefresh = refresh().finally(() => {
      if (!current()) return
      runRefresh = undefined
      if (runDirty) {
        runDirty = false
        return refreshRuns()
      }
      scheduleRunPoll()
    })
    return runRefresh
  }

  async function loadLinkedTask(nextSession: TeamSession, currentGeneration: number): Promise<void> {
    if (!nextSession.task_id) { if (currentGeneration === generation) task.value = null; return }
    try {
      const nextTask = await getTeamTask(nextSession.task_id)
      if (currentGeneration === generation) task.value = nextTask
    } catch (failure) {
      if (currentGeneration === generation) runError.value = errorMessage(failure)
    }
  }

  function authorizedRoom(snapshot: TeamSession): boolean {
    if (snapshot.id !== sessionID.value || snapshot.team_id !== teamID.value) return false
    // Legacy snapshots can lack membership details. Never accept an explicit removal.
    return !snapshot.participants.length || snapshot.participants.some(p => p.user_id === user.value?.id && p.state === 'active')
  }

  function subscribeAuthorizedRoom(room: string): void {
    if (capabilities.value?.collaboration && deliveryReady.value) subscribeTeamSession(room)
  }

  async function load(): Promise<void> {
    if (historyScope && deliveryReady.value && confirmed && !accessRevoked.value && !syncPromise && !hasHistoryGap()) recentHistory.put(historyScope, confirmed)
    const currentGeneration = ++generation, room = sessionID.value
    const current = () => generation === currentGeneration && sessionID.value === room
    const report = (failure: unknown) => { if (current()) { authorityFailure(failure); error.value = errorMessage(failure) } }
    historyScope = accountScope.value
    resetHistory()
    loading.value = true
    error.value = ''; runError.value = ''; accessRevoked.value = false; subscribed.value = false
    session.value = null; context.value = null; capabilities.value = null
    events.value = []; calls.value = []; runs.value = []; runContext.value = null; task.value = null
    pendingMessages.value = []
    clearCallPoll(); clearSessionPoll(); resetRunRefresh()
    connect()
    const outbox = restoreOutbox(false).catch(report)
    const activate = () => {
      if (!current() || deliveryReady.value) return
      deliveryReady.value = true
      subscribeAuthorizedRoom(room)
      scheduleSessionPoll()
      void refreshCalls()
      void outbox.then(async () => {
        if (!current()) return
        await reconcileUnknown()
        if (current()) void flushOutbox()
      }).catch(report)
    }
    try {
      const nextSession = await getTeamSession(room)
      if (!current()) return
      if (!authorizedRoom(nextSession)) { revokeAccess(); return }
      session.value = nextSession
      const member = participantVersion(nextSession, user.value?.id)
      const saved = recentHistory.get(historyScope)
      if (member) confirmed = { member, after: 0, through: 0, rows: [] }
      void getTeamContext(room).then(snapshot => {
        if (!current()) return
        context.value = snapshot
        if (snapshot && latestRun.value?.context_version === snapshot.version) runContext.value = snapshot
      }).catch(failure => { if (current()) reportRead('session', failure) })
      void refreshRuns()
      void loadLinkedTask(nextSession, currentGeneration)
      void getTeamCapabilities().then(async caps => {
        if (!current()) return
        if (caps.reads_enabled === false) { revokeAccess(); return }
        capabilities.value = caps
        subscribeAuthorizedRoom(room)
        await outbox
        if (current() && deliveryReady.value) void flushOutbox()
      }).catch(report)
      // Older Relays without participant versions or certified page ranges
      // keep the original barrier. The tail never certifies the missing prefix.
      await catchUp(0, member && saved?.member === member ? saved : undefined, nextSession.latest_event_seq, member ? activate : undefined)
        .then(activate, () => { /* catchUp reports the failure. */ })
    } catch (failure) {
      report(failure)
    } finally {
      if (current()) loading.value = false
    }
  }

  function recoverOnline(): void {
    if (accessRevoked.value || (loading.value && !deliveryReady.value) || disposed) return
    if (!deliveryReady.value || !session.value || !capabilities.value) { void load(); return }
    void restoreOutbox().then(flushOutbox).catch(failure => { error.value = errorMessage(failure) })
  }

  async function reloadSession(): Promise<void> {
    const g = generation, room = sessionID.value
    try {
      const [next, snapshot] = await Promise.all([getTeamSession(room), getTeamContext(room)])
      if (generation !== g || room !== sessionID.value) return
      if (!authorizedRoom(next)) { revokeAccess(); return }
      if (session.value && next.revision < session.value.revision) return
      session.value = next
      context.value = snapshot
      await refreshRuns()
      if (g === generation && session.value) await loadLinkedTask(session.value, g)
    } catch (failure) {
      if (g === generation) { authorityFailure(failure); error.value = errorMessage(failure) }
    }
  }

  async function mutateRun(send: () => Promise<TeamRun>, snapshot?: TeamContextSnapshot): Promise<boolean> {
    const g = generation, room = sessionID.value
    const current = () => !disposed && !accessRevoked.value && generation === g && room === sessionID.value
    runBusy.value = true
    runError.value = ''
    try {
      const next = await send()
      if (!current() || next.team_session_id !== room) return false
      // A list read started before this command cannot undo its result.
      // Conversely, a faster journal notification may already have settled it.
      const known = runs.value.find(run => run.id === next.id)
      if (known && (known !== latestRun.value || known.revision > next.revision)) return true
      runMutation++
      runs.value = [next, ...runs.value.filter(run => run.id !== next.id)]
      if (snapshot) runContext.value = snapshot
      scheduleRunPoll()
      return true
    } catch (failure) {
      if (current()) {
        runError.value = errorMessage(failure)
        await refreshRuns()
      }
      return false
    } finally { if (current()) runBusy.value = false }
  }

  async function createRun(coordinatorOfferID: string,options?:{strategy?:'peer_review_v1';topic?:string;mode:import('../types/team').TeamRunMode;participantOfferIDs:string[];maxRounds:number;budget:TeamRun['budget'];requestID:string}): Promise<boolean> {
    if ((!context.value && !options?.strategy) || !autorunEnabled.value || runBusy.value) return false
    const snapshot = context.value
    return mutateRun(() => createTeamRun(sessionID.value, {
      coordinatorOfferID, contextVersion: snapshot?.version ?? session.value?.current_context_version ?? 0, ...options,
    }), snapshot??undefined)
  }

  async function controlRun(action: 'pause' | 'resume' | 'cancel'): Promise<boolean> {
    const current = latestRun.value
    if (!current || runBusy.value) return false
    return mutateRun(() => controlTeamRun(current, action))
  }

  async function supplementRunInput(content: string): Promise<boolean> {
    const current = latestRun.value
    if (!current || (current.state !== 'waiting_input' && !(current.strategy && current.state==='paused')) || !content.trim() || runBusy.value) return false
    return mutateRun(() => supplementTeamRun(current, content.trim()))
  }

  async function suggestRunPause(): Promise<boolean> {
    const current = latestRun.value
    if (!current || runBusy.value) return false
    runBusy.value = true
    runError.value = ''
    try {
      const result = await appendTeamMessage(sessionID.value, {
        content: `建议暂停自动协作运行 ${current.id}，请共享会话创建人确认。`,
        targetMode: 'discussion', targetOfferIDs: [], referenceEventID: null,
      })
      mergeEvents([result.event])
      return true
    } catch (failure) {
      runError.value = errorMessage(failure)
      return false
    } finally { runBusy.value = false }
  }

  async function withdrawAgent(offerID: string): Promise<boolean> {
    if (!session.value || runBusy.value) return false
    const g = generation
    runBusy.value = true
    runError.value = ''
    try {
      const updated = await setTeamSessionAgentBinding(session.value, offerID, false)
      if (g !== generation) return false
      if (!authorizedRoom(updated)) { revokeAccess(); return false }
      if (updated.revision >= session.value.revision) session.value = updated
      return true
    } catch (failure) {
      if (g !== generation || authorityFailure(failure)) return false
      runError.value = errorMessage(failure)
      await reloadSession()
      return false
    } finally { if (g === generation) runBusy.value = false }
  }

  async function sendMessage(input:{targetMode:TeamMessageTargetMode;targetOfferIDs?:string[];referenceEventID?:string|null}):Promise<boolean>{
    const content=draft.value.trim()
    if(!content||!canSend.value||!user.value||(!['discussion','session_default'].includes(input.targetMode)&&!callableBindings.value.length))return false
    const question = input.targetMode === 'readonly_offer'
    if (question && (!input.targetOfferIDs?.length || input.targetOfferIDs.length > 16 || input.targetOfferIDs.some(id => !callableBindings.value.some(b => b.offer_id === id && b.read_only_question)))) return false
    sending.value=true;error.value=''
    const g = generation
    try{
      const request=crypto.randomUUID(),scope=accountScope.value
      const row:TeamOutboxMessage={key:scope+':'+request,scope,session_id:sessionID.value,author_user_id:user.value.id,request_id:request,content,
        ...(question ? {context_version:session.value!.current_context_version} : {}),
        target_mode:input.targetMode,target_offer_ids:input.targetOfferIDs??[],reference_event_id:input.referenceEventID??null,created_at:new Date().toISOString(),state:'queued'}
      await teamOutbox.put(row)
      if (g !== generation || scope !== accountScope.value || accessRevoked.value) return false
      pendingMessages.value.push(row);clearDraft();void flushOutbox();return true
    } catch (failure) {
      if (g === generation) error.value = errorMessage(failure)
      return false
    } finally { if (g === generation) sending.value = false }
  }

  function installSubscriptionHandlers(): void {
    disposers = [
      onEvent('team_collaboration_event', message => {
        if (!deliveryReady.value || !capabilities.value?.collaboration || accessRevoked.value || message.team_session_id !== sessionID.value || !message.event) return
        const fillingGap = hasHistoryGap()
        mergeEvents([message.event])
        if (!fillingGap && hasHistoryGap()) void catchUp().catch(() => {})
        if (changesRun(message.event)) requestRunRefresh()
      }),
      onEvent('team_collaboration_subscription', message => {
        if (!deliveryReady.value || message.team_session_id !== sessionID.value) return
        subscribed.value = message.subscribed === true
        if (!subscribed.value) return
        // The ACK can race a pending HTTP snapshot even when no live frame
        // reveals the intervening gap. Never advance read receipts from it.
        const high = message.shared_high_water
        if (high !== undefined && Number.isSafeInteger(high)) sharedHighWater = Math.max(sharedHighWater, high)
        void catchUp().catch(() => {})
      }),
      onEvent('team_collaboration_subscription_error', message => {
        if (message.team_session_id !== sessionID.value) return
        const g=generation
        // Older Relays disable subscriptions together with writes. Confirm
        // HTTP read authority before treating their refusal as revocation.
        void Promise.all([getTeamSession(sessionID.value),getTeamCapabilities()]).then(([snapshot,caps])=>{
          if(g!==generation)return
          if(!authorizedRoom(snapshot)){revokeAccess();return}
          if(!caps.collaboration && caps.reads_enabled !== false){capabilities.value=caps;subscribed.value=false;scheduleSessionPoll()}
          else {revokeAccess();error.value='无法订阅此共享会话'}
        }).catch(failure=>{if(g===generation){authorityFailure(failure);error.value=errorMessage(failure)}})
      }),
      onEvent('team_collaboration_access_revoked', message => {
        recentHistory.evictRoom(message.team_session_id ?? '')
        if (message.team_session_id !== sessionID.value) return
        revokeAccess()
      }),
      onEvent('connection_restored', () => {
        if ((loading.value && !deliveryReady.value) || accessRevoked.value) return
        if (!deliveryReady.value || !session.value || !capabilities.value) { recoverOnline(); return }
        subscribed.value = false
        resumePolling()
        if (readFailures.has('session')) scheduleSessionPoll(0)
        if(capabilities.value?.collaboration)subscribeTeamSession(sessionID.value)
        wakeCalls()
        const latestSequence = contiguousEventSeq.value
        void catchUp(latestSequence).catch(() => {})
        void restoreOutbox().then(flushOutbox).catch(f=>{error.value=errorMessage(f)})
        void refreshRuns()
      }),
    ]
  }

  watch([teamID, sessionID], ([, next], [, previous]) => {
    if (previous) unsubscribeTeamSession(previous)
    if (next) void load()
  })

  watch(() => connected.value, online => { if (online) recoverOnline() })

  watch(() => user.value?.id, () => {
    generation++
    clearCallPoll(); clearSessionPoll(); resetRunRefresh()
    recentHistory.clear()
    resetHistory()
    runs.value = []; runContext.value = null; pendingMessages.value = []; events.value = []; calls.value = []
    session.value = null; context.value = null; task.value = null; capabilities.value = null
    subscribed.value = false
    accessRevoked.value = true
    unsubscribeTeamSession(sessionID.value)
  }, { flush: 'sync' })
  onMounted(() => {
    disposed = false
    installSubscriptionHandlers()
    document.addEventListener('visibilitychange', becameVisible)
    window.addEventListener('online', recoverOnline)
    void load()
  })
  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', becameVisible)
    window.removeEventListener('online', recoverOnline)
    generation++
    clearCallPoll()
    clearSessionPoll()
    resetRunRefresh()
    unsubscribeTeamSession(sessionID.value)
    disposers.forEach(dispose => dispose())
  })

  return {
    pendingMessages,contiguousEventSeq,cancelFailedQuestion,retryMessage,reconcileMessage,markRead,
    session, events, calls, context, runContext, runs, latestRun, task, capabilities, draft, mentions, referenceID, loading, sending,
    runBusy, error, runError, connected, subscribed, idlePolling, accessRevoked, callableBindings, autorunEnabled,
    readOnlyReason, canSend, load, reloadSession, refreshCalls, refreshRuns, sendMessage, createRun,
    controlRun, supplementRunInput, suggestRunPause, withdrawAgent,
  }
}
