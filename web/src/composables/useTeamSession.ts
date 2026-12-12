import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'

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
import { useScopedSessionDraft } from './useScopedSessionState'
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
  let historyReady = false
  let flushing=false
  const scope = computed(() => ({ type: 'team' as const, teamId: teamID.value }))
  const { draft, clearDraft } = useScopedSessionDraft(scope, sessionID, accountScope)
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
  const error = ref('')
  const runError = ref('')
  const accessRevoked = ref(false)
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
  const autorunEnabled = computed(() => session.value?.current_user_role !== 'viewer' && capabilities.value?.autorun === true && capabilities.value.writes_enabled === true)
  const readOnlyReason = computed(() => {
    if (session.value?.current_user_role === 'viewer') return t('team.viewer_read_only')
    if (accessRevoked.value) return '你已无权访问此共享会话'
    if (!session.value) return '共享会话尚未加载'
    if (session.value.state === 'paused') return '共享会话已暂停'
    if (session.value.state !== 'active') return '共享会话为只读状态'
    if (capabilities.value?.writes_enabled !== true) return '团队写入暂不可用'
    return ''
  })
  const canSend = computed(() => !loading.value && !sending.value && !readOnlyReason.value)

  function mergeEvents(nextEvents: TeamEvent[], advance = true): void {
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
    if (advance && historyReady && nextEvents.some(event => event.event_seq > last && (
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
    return (events.value.at(-1)?.event_seq ?? 0) > contiguousEventSeq.value
  }

  async function catchUp(afterSequence = contiguousEventSeq.value, saved?: TeamHistoryWindow, latest = 0): Promise<void> {
    if (syncPromise) return syncPromise
    const beforeSync = contiguousEventSeq.value, fillingGap = hasHistoryGap()
    const currentGeneration = generation, room = sessionID.value
    const current = () => currentGeneration === generation && room === sessionID.value && !accessRevoked.value
    const run = async () => {
      let cursor: number | null = saved?.through ?? Math.min(afterSequence, confirmed?.through ?? afterSequence)
      const tailIds = new Set<string>()
      if (!saved && cursor === 0 && latest > 100) {
        // Expose the recent conversation while its older pages load. A tail alone
        // cannot advance the contiguous read receipt or the saved history cursor.
        const tail = await listTeamEvents(room, latest - 40, 40)
        if (!current()) return
        if (tail.shared_high_water !== undefined && !tail.reset_required) {
          for (const event of tail.events) tailIds.add(event.id)
          mergeEvents(tail.events, false)
        }
      }
      do {
        let before: number = cursor
        const page: Awaited<ReturnType<typeof listTeamEvents>> = saved ? await listTeamEvents(room, cursor, 100, saved.after) : await listTeamEvents(room, cursor, 100)
        if (!current()) return
        const floor = page.retained_after_seq ?? 0
        const through = page.completed_through
        const certified = Number.isSafeInteger(page.shared_high_water) && Number.isSafeInteger(through) &&
          Number.isSafeInteger(floor) && floor >= 0 && typeof page.reset_required === 'boolean' &&
          through! >= floor && through! <= page.shared_high_water!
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
        if (page.reset_required) {
          events.value = []
          readPosition = newReadPosition()
          continuous.reset(floor)
          contiguousEventSeq.value = floor
          before = floor
          if (confirmed) confirmed = { ...confirmed, after: floor, through: floor, rows: [] }
        } else if (floor > 0 && (events.value[0]?.event_seq ?? Infinity) <= floor) {
          events.value = events.value.filter(row => row.event_seq > floor)
        }
        for (const event of page.events) tailIds.delete(event.id)
        if (page.next_cursor === null && tailIds.size) events.value = events.value.filter(row => !tailIds.has(row.id))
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
        cursor = page.next_cursor
        if (cursor !== null && cursor <= before) throw new Error('消息历史未推进，请重试同步')
      } while (cursor !== null)
    }
    const work = run()
    syncPromise = work
    try {
      await work
      // One immediate follow-up can cover a gap opened during the read. If
      // the server cannot certify any progress, let the regular poll retry.
      if (current() && hasHistoryGap() && (!fillingGap || contiguousEventSeq.value > beforeSync)) {
        queueMicrotask(() => { if (current()) void catchUp().catch(() => {}) })
      }
    } catch (failure) {
      if (current()) { authorityFailure(failure); error.value = errorMessage(failure) }
      throw failure
    } finally {
      if (syncPromise === work) syncPromise = undefined
    }
  }

  function revokeAccess() {
    recentHistory.delete(accountScope.value)
    confirmed = undefined
    historyReady = false
    void teamDeliveryCache.purge(deliveryCacheScope(user.value?.id || 0, getRelayOrigin()), { session: sessionID.value }).catch(() => {})
    void teamOutbox.blockScope(accountScope.value).catch(() => {})
    generation++
    pendingMessages.value = []; calls.value = []; events.value = []; session.value = null; context.value = null
    capabilities.value = null; runs.value = []; runContext.value = null; task.value = null; draft.value = ''
    readPosition = newReadPosition()
    continuous.reset(); contiguousEventSeq.value = 0; syncPromise = undefined
    clearCallPoll(); clearSessionPoll(); resetRunRefresh()
    accessRevoked.value = true; subscribed.value = false; loading.value = false
    unsubscribeTeamSession(sessionID.value)
  }
  function authorityFailure(failure:unknown){if(failure instanceof TeamApiError && [401,403,404].includes(failure.status)){revokeAccess();return true}return false}
  async function restoreOutbox(){
    const scope=accountScope.value,g=generation
    if(!user.value)return
    const rows=await teamOutbox.list(scope)
    if(scope!==accountScope.value||g!==generation)return
    pendingMessages.value=rows.map(p=>p.state==='sending'?{...p,state:'unknown'}:p)
    for(const row of pendingMessages.value)if(row.state==='unknown')await reconcileMessage(row.request_id)
  }
  async function reconcileMessage(request:string):Promise<boolean>{
    const row=pendingMessages.value.find(p=>p.request_id===request)
    if(!row||row.scope!==accountScope.value||accessRevoked.value)return false
    const g=generation
    let authorized=false
    try{
      await getTeamSession(row.session_id);authorized=true
      const result=await findTeamMessage(row.session_id,row.request_id)
      if(g!==generation||row.scope!==accountScope.value)return false
      mergeEvents([result.event]);pendingMessages.value=pendingMessages.value.filter(p=>p.key!==row.key);await teamOutbox.remove(row.key);return true
    }catch(failure){
      if(g===generation){
        error.value=errorMessage(failure)
        if(!authorized)authorityFailure(failure);
        if(authorized && failure instanceof TeamApiError && failure.status===404){row.state='failed';row.error='未找到原消息，可使用原请求重试';await teamOutbox.put({...row})}
      }
      return false
    }
  }
  async function flushOutbox(){
    if (!pendingMessages.value.some(row => row.state === 'queued')) return
    if(flushing||capabilities.value?.writes_enabled!==true||!connected.value||navigator.onLine===false||!user.value||accessRevoked.value||!session.value)return
    flushing=true
    let madeProgress=false
    const g=generation,scope=accountScope.value
    try{
      // Reauthorize after reconnect before even the first persisted send.
      let authorizedSession = await getTeamSession(sessionID.value)
      for(const row of [...pendingMessages.value]){
        if(g!==generation||scope!==accountScope.value||accessRevoked.value||!connected.value)break
        if (row.state === 'failed' && authorizedSession.round_budget !== undefined && authorizedSession.rounds_used === authorizedSession.round_budget) continue
        if(row.state!=='queued')break
        row.state='sending';await teamOutbox.put({...row})
        try{
          const result=await appendTeamMessage(row.session_id,{requestID:row.request_id,content:row.content,targetMode:row.target_mode,targetOfferIDs:row.target_offer_ids,referenceEventID:row.reference_event_id,...(row.target_mode === 'readonly_offer' ? {contextVersion:row.context_version} : {})})
          if(g!==generation||scope!==accountScope.value)break
          mergeEvents([result.event]);pendingMessages.value=pendingMessages.value.filter(p=>p.key!==row.key);await teamOutbox.remove(row.key);madeProgress=true
        }catch(failure){
          if(!pendingMessages.value.some(p=>p.key===row.key))continue
          row.state=failure instanceof TeamApiError && failure.status>=400 && failure.status<500 ? 'failed':'unknown'
          row.error=errorMessage(failure);await teamOutbox.put({...row})
          if(g===generation)error.value=row.error
          if (failure instanceof TeamApiError && failure.code === 'budget_exhausted') {
            authorizedSession = await getTeamSession(sessionID.value)
            continue
          }
          break // preserve queue order until the preceding result is resolved
        }
      }
    }catch(failure){if(g===generation){authorityFailure(failure);error.value=errorMessage(failure)}}finally{flushing=false;if(madeProgress&&pendingMessages.value[0]?.state==='queued'&&connected.value&&!accessRevoked.value)queueMicrotask(()=>void flushOutbox())}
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
    if (disposed || capabilities.value?.reads_enabled === undefined || accessRevoked.value ||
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

  function scheduleSessionPoll(): void {
    clearSessionPoll()
    if (disposed || accessRevoked.value) return
    const currentGeneration = generation
    const currentSessionID = sessionID.value
    sessionPollTimer = setTimeout(async () => {
      sessionPollTimer = undefined
      try {
        const nextSession = await getTeamSession(currentSessionID)
        if (disposed || accessRevoked.value || currentGeneration !== generation) return
        // A sidebar mutation or another participant can change metadata without
        // appending a discussion event. Do not overwrite a newer local mutation.
        if (!session.value || (nextSession.revision >= session.value.revision && !sameTeamSnapshot(session.value, nextSession))) {
          session.value = nextSession
          if (nextSession.agent_bindings.some(binding => binding.active_call)) wakeCalls()
        }
        if (!subscribed.value || hasHistoryGap() || nextSession.latest_event_seq > contiguousEventSeq.value) await catchUp()
        if (disposed || accessRevoked.value || currentGeneration !== generation) return
        if ((context.value?.version ?? 0) !== session.value.current_context_version) {
          const nextContext = await getTeamContext(currentSessionID)
          if (!disposed && !accessRevoked.value && currentGeneration === generation
            && nextContext?.version === session.value?.current_context_version) context.value = nextContext
        }
      } catch (failure) {
        if (!disposed && !accessRevoked.value && currentGeneration === generation) {authorityFailure(failure);error.value = errorMessage(failure)}
      } finally {
        if (currentGeneration === generation) scheduleSessionPoll()
      }
    }, 5_000)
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
    if (disposed || accessRevoked.value || !historyReady) return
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
      active = next.some(call => ['pending', 'dispatched', 'accepted'].includes(call.state))
      if (sameTeamSnapshot(calls.value, next)) return
      const previousStates = new Map(calls.value.map(call => [call.id, call.state]))
      calls.value = next
      // Native bindings may appear asynchronously. Foreign owners' IDs stay hidden.
      if (next.some(call => call.state !== 'pending' && previousStates.get(call.id) !== call.state &&
        session.value?.agent_bindings.some(binding => binding.offer_id === call.offer_id && !binding.native_session_id))) {
        const updated = await getTeamSession(room)
        if (current() && (!session.value || updated.revision >= session.value.revision) &&
          !sameTeamSnapshot(session.value, updated)) session.value = updated
      }
    } catch (failure) {
      if (current()) { authorityFailure(failure); error.value = errorMessage(failure) }
    } finally {
      if (current()) {
        callRefreshing = false
        // Retain a bounded fallback for a missed frame or a late reconciliation.
        scheduleCalls(callDirty ? Math.max(0, nextCallAt - Date.now()) : active ? callInterval : 8_000)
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
        if (!run) runContext.value = null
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

  function subscribeAuthorizedRoom(room: string): void {
    if (capabilities.value?.collaboration && historyReady) subscribeTeamSession(room)
  }

  async function load(): Promise<void> {
    if (historyScope && historyReady && confirmed && !accessRevoked.value) recentHistory.put(historyScope, confirmed)
    const currentGeneration = ++generation, room = sessionID.value
    const current = () => generation === currentGeneration && sessionID.value === room
    const report = (failure: unknown) => { if (current()) { authorityFailure(failure); error.value = errorMessage(failure) } }
    historyScope = accountScope.value
    confirmed = undefined
    historyReady = false
    loading.value = true
    error.value = ''; runError.value = ''; accessRevoked.value = false; subscribed.value = false
    session.value = null; context.value = null; capabilities.value = null
    events.value = []; calls.value = []; runs.value = []; runContext.value = null; task.value = null
    readPosition = newReadPosition()
    continuous.reset(); contiguousEventSeq.value = 0; syncPromise = undefined; pendingMessages.value = []
    clearCallPoll(); clearSessionPoll(); resetRunRefresh()
    connect()
    const outbox = restoreOutbox().catch(report)
    try {
      const nextSession = await getTeamSession(room)
      if (!current()) return
      if (nextSession.id !== room || nextSession.team_id !== teamID.value) { revokeAccess(); return }
      session.value = nextSession
      const member = participantVersion(nextSession, user.value?.id)
      const saved = recentHistory.get(historyScope)
      if (member) confirmed = { member, after: 0, through: 0, rows: [] }
      void getTeamContext(room).then(snapshot => {
        if (!current()) return
        context.value = snapshot
        if (snapshot && latestRun.value?.context_version === snapshot.version) runContext.value = snapshot
      }).catch(report)
      void refreshRuns()
      void loadLinkedTask(nextSession, currentGeneration)
      void getTeamCapabilities().then(async caps => {
        if (!current()) return
        capabilities.value = caps
        subscribeAuthorizedRoom(room)
        await outbox
        if (current() && historyReady) void flushOutbox()
      }).catch(report)
      await catchUp(0, member && saved?.member === member ? saved : undefined, nextSession.latest_event_seq)
      if (!current()) return
      historyReady = true
      loading.value = false
      subscribeAuthorizedRoom(room)
      scheduleSessionPoll()
      void refreshCalls()
      await outbox
      if (current()) void flushOutbox()
    } catch (failure) {
      report(failure)
    } finally {
      if (current()) loading.value = false
    }
  }

  function recoverOnline(): void {
    if (accessRevoked.value || loading.value || disposed) return
    if (!historyReady || !session.value || !capabilities.value) { void load(); return }
    void restoreOutbox().then(flushOutbox).catch(failure => { error.value = errorMessage(failure) })
  }

  async function reloadSession(): Promise<void> {
    const g = generation, room = sessionID.value
    try {
      const [next, snapshot] = await Promise.all([getTeamSession(room), getTeamContext(room)])
      if (generation !== g || room !== sessionID.value) return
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

  async function createRun(coordinatorOfferID: string,options?:{mode:import('../types/team').TeamRunMode;participantOfferIDs:string[];maxRounds:number;budget:TeamRun['budget'];requestID:string}): Promise<boolean> {
    if (!context.value || !autorunEnabled.value || runBusy.value) return false
    const snapshot = context.value
    return mutateRun(() => createTeamRun(sessionID.value, {
      coordinatorOfferID, contextVersion: snapshot.version, ...options,
    }), snapshot)
  }

  async function controlRun(action: 'pause' | 'resume' | 'cancel'): Promise<boolean> {
    const current = latestRun.value
    if (!current || runBusy.value) return false
    return mutateRun(() => controlTeamRun(current, action))
  }

  async function supplementRunInput(content: string): Promise<boolean> {
    const current = latestRun.value
    if (!current || current.state !== 'waiting_input' || !content.trim() || runBusy.value) return false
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
    runBusy.value = true
    runError.value = ''
    try {
      session.value = await setTeamSessionAgentBinding(session.value, offerID, false)
      return true
    } catch (failure) {
      runError.value = errorMessage(failure)
      await reloadSession()
      return false
    } finally { runBusy.value = false }
  }

  async function sendMessage(input:{targetMode:TeamMessageTargetMode;targetOfferIDs?:string[];referenceEventID?:string|null}):Promise<boolean>{
    const content=draft.value.trim()
    if(!content||!canSend.value||!user.value||(!['discussion','session_default'].includes(input.targetMode)&&!callableBindings.value.length))return false
    const question = input.targetMode === 'readonly_offer'
    if (question && (!input.targetOfferIDs?.length || input.targetOfferIDs.length > 16 || input.targetOfferIDs.some(id => !callableBindings.value.some(b => b.offer_id === id && b.read_only_question)))) return false
    sending.value=true;error.value=''
    try{
      const request=crypto.randomUUID(),scope=accountScope.value
      const row:TeamOutboxMessage={key:scope+':'+request,scope,session_id:sessionID.value,author_user_id:user.value.id,request_id:request,content,
        ...(question ? {context_version:session.value!.current_context_version} : {}),
        target_mode:input.targetMode,target_offer_ids:input.targetOfferIDs??[],reference_event_id:input.referenceEventID??null,created_at:new Date().toISOString(),state:'queued'}
      await teamOutbox.put(row)
      if(scope!==accountScope.value)return false
      pendingMessages.value.push(row);clearDraft();void flushOutbox();return true
    }catch(failure){error.value=errorMessage(failure);return false}finally{sending.value=false}
  }

  function installSubscriptionHandlers(): void {
    disposers = [
      onEvent('team_collaboration_event', message => {
        if (!historyReady || accessRevoked.value || message.team_session_id !== sessionID.value || !message.event) return
        const fillingGap = hasHistoryGap()
        mergeEvents([message.event])
        if (!fillingGap && hasHistoryGap()) void catchUp().catch(f=>{error.value=errorMessage(f)})
        if (changesRun(message.event)) requestRunRefresh()
      }),
      onEvent('team_collaboration_subscription', message => {
        if(historyReady && message.team_session_id===sessionID.value){subscribed.value=message.subscribed===true;if(subscribed.value)void catchUp().catch(f=>{error.value=errorMessage(f)})}
      }),
      onEvent('team_collaboration_subscription_error', message => {
        if (message.team_session_id !== sessionID.value) return
        const g=generation
        // Older Relays disable subscriptions together with writes. Confirm
        // HTTP read authority before treating their refusal as revocation.
        void Promise.all([getTeamSession(sessionID.value),getTeamCapabilities()]).then(([,caps])=>{
          if(g!==generation)return
          if(!caps.collaboration){capabilities.value=caps;subscribed.value=false;scheduleSessionPoll()}
          else {revokeAccess();error.value='无法订阅此共享会话'}
        }).catch(failure=>{if(g===generation){authorityFailure(failure);error.value=errorMessage(failure)}})
      }),
      onEvent('team_collaboration_access_revoked', message => {
        recentHistory.evictRoom(message.team_session_id ?? '')
        if (message.team_session_id !== sessionID.value) return
        revokeAccess()
      }),
      onEvent('connection_restored', () => {
        if (loading.value || accessRevoked.value) return
        if (!historyReady || !session.value || !capabilities.value) { recoverOnline(); return }
        if(capabilities.value?.collaboration)subscribeTeamSession(sessionID.value)
        wakeCalls()
        const latestSequence = contiguousEventSeq.value
        void catchUp(latestSequence).catch(failure => { error.value = errorMessage(failure) })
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
    readPosition = newReadPosition()
    recentHistory.clear()
    confirmed = undefined
    historyReady = false
    runs.value = []; runContext.value = null; pendingMessages.value = []; events.value = []; calls.value = []
    session.value = null
    accessRevoked.value = true
    unsubscribeTeamSession(sessionID.value)
  })
  onMounted(() => {
    disposed = false
    installSubscriptionHandlers()
    window.addEventListener('online', recoverOnline)
    void load()
  })
  onBeforeUnmount(() => {
    disposed = true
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
    session, events, calls, context, runContext, runs, latestRun, task, capabilities, draft, loading, sending,
    runBusy, error, runError, connected, subscribed, callableBindings, autorunEnabled,
    readOnlyReason, canSend, load, reloadSession, refreshRuns, sendMessage, createRun,
    controlRun, supplementRunInput, suggestRunPause, withdrawAgent,
  }
}
