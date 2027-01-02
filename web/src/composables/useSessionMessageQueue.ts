import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { createClientId } from '../utils/clientId'
import type { Submission } from '../services/sessionDraftStore'

type Item = { id: string; content: string; state: 'pending' | 'dispatching' | 'running' | 'unknown' | 'failed' }
type Action = 'enqueue' | 'steer' | 'cancel' | 'resume' | 'reorder'
type Command = {
  type: 'message_queue'; session_id: string; action: Action; request_id: string
  version: number; content?: string; item_id?: string; item_ids?: string[]
  expected_turn_id?: string; daemon_id?: string
}
type Recovery = {
  pending: Ref<Submission[]>
  settle(request: string, status:'accepted'|'failed', reason?: string): void
  dispatch(request: string): void
  host(): string
  target(): string
}

// A command ID, the stable item ID and the eventual native dispatch ID have
// separate lifetimes. Never replay a command to discover what happened to it.
export function useSessionMessageQueue(
  session: Ref<string>, scope: Ref<string>, enabled: Ref<boolean>, online: Ref<boolean>,
  draft: Ref<string>, send: (message: Record<string, unknown>) => boolean, recovery?: Recovery,
) {
  const items = ref<Item[]>([])
  const version = ref(-1)
  let minimumVersion = 0
  const blocked = ref('')
  const error = ref('')
  const pending = ref<Command>()
  const fresh = ref(false)
  const lookupSupported = ref(false)
  const reads = new Map<string, {item?: string; request?: string}>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const visible = computed(() => items.value.filter(item => item.state !== 'running'))
  const unresolved = computed(() => recovery?.pending.value.filter(d=>d.kind !== 'input' && d.item) || [])
  const ready = computed(() => enabled.value && online.value && fresh.value && !pending.value && version.value >= 0)
  const recoveryVerified = computed(() => ready.value && lookupSupported.value
    && blocked.value !== 'execution_unresolved' && !unresolved.value.length
    && !items.value.some(item => item.state === 'unknown' || item.state === 'dispatching'))
  const canResume = computed(() => ready.value && blocked.value !== 'execution_unresolved' && !unresolved.value.length
    && !items.value.some(item => !['pending', 'failed'].includes(item.state)))
  const canSteer = computed(() => ready.value && lookupSupported.value && !blocked.value
    && (!recovery || !!recovery.target()) && !items.value.some(item => ['dispatching', 'unknown'].includes(item.state)))

  // A stop receipt proves the queue changed, but does not contain its items.
  // Do not use it as a snapshot or allow an older read to enable mutations.
  function observeStopVersion(next: unknown) {
    if (next == null) return true
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < Math.max(minimumVersion, version.value)) return false
    minimumVersion = next
    if (version.value < next) fresh.value = false
    return true
  }

  function refresh() {
    clearTimeout(timer)
    reads.clear()
    if (!enabled.value || !online.value) return
    const command = pending.value
    const targets = new Map(unresolved.value.map(d=>[d.item!,d.request]))
    if (command?.content && command.item_id) targets.set(command.item_id,command.request_id)
    if (command) {
      if (!command.content) pending.value = undefined
      error.value = 'session.queue.checking'
    }
    function read(request?:string,item?:string) {
      const request_id = createClientId()
      reads.set(request_id,{item,request})
      if (!send({type:'message_queue',action:'read',session_id:session.value,request_id,
        ...(item ? {lookup_item_id:item}:{}),...(recovery ? {daemon_id:recovery.host()}:{})})) {
        reads.delete(request_id)
        error.value = 'session.queue.read_failed'
        fresh.value = false
      }
    }
    if (targets.size) targets.forEach(read)
    else read()
    timer = setTimeout(() => {
      if ([...reads.values()].some(read=>read.item) || !fresh.value) {
        error.value = 'session.queue.read_failed'
        fresh.value = false
      }
    }, 10000)
  }

  function receive(msg: any) {
    if (!enabled.value || !online.value || msg.session_id !== session.value) return
    const request = pending.value
    const matches = request && msg.request_id === request.request_id
    const read = reads.get(msg.request_id)
    if (msg.request_id && !matches && !read) return
    if (msg.error) {
      if (read) {
        lookupSupported.value = false
        reads.delete(msg.request_id)
        if (!fresh.value || read.item || msg.error !== 'queue_unavailable') {
          error.value = 'session.queue.read_failed'
          fresh.value = false
        }
        return
      }
      if (!matches) return
      if (request.content && !['queue_limit','invalid_request','queue_changed','queue_unavailable'].includes(msg.error)) {
        error.value = 'session.queue.checking'
        return
      }
      pending.value = undefined
      if (request.content) recovery?.settle(request.request_id,'failed',msg.error)
      error.value = msg.error === 'queue_changed' ? 'session.queue.changed' : failureFor(request)
      clearTimeout(timer)
      if (msg.error === 'queue_changed') refresh()
      return
    }
    if (!Number.isSafeInteger(msg.version) || msg.version < 0 || !Array.isArray(msg.items)) return
    // Capability proof belongs to the authenticated read on this connection.
    // A broadcast (even a newer snapshot) cannot grant this permission.
    if (msg.version >= Math.max(minimumVersion, version.value)) {
      if (read) lookupSupported.value = msg.queue_lookup_v1 === true
      items.value = msg.items
      version.value = msg.version
      fresh.value = true
      blocked.value = msg.blocked || ''
      if (!request && (reads.size || error.value === 'session.queue.read_failed')) error.value = ''
      if (read && !read.item) reads.delete(msg.request_id)
    }
    if (read?.item && read.request) {
      reads.delete(msg.request_id)
      const lookup = msg.lookup
      if (lookup?.item_id === read.item && ['present','seen'].includes(lookup.status)) {
        recovery?.settle(read.request,'accepted')
        if (request?.request_id === read.request) pending.value = undefined
        error.value = lookup.status === 'seen' ? 'session.queue.seen' : ''
        if (typeof lookup.request_id === 'string' && lookup.request_id) recovery?.dispatch(lookup.request_id)
      } else error.value = 'session.queue.checking'
    }
    if (matches) {
      if (request.content) recovery?.settle(request.request_id,'accepted')
      pending.value = undefined
      error.value = ''
    }
    if (!pending.value && !reads.size) clearTimeout(timer)
  }

  function failureFor(command: Command) {
    return command.content ? 'session.queue.submit_failed' : 'session.queue.failed'
  }

  function submit(action: Action, data: Pick<Command, 'content' | 'item_id' | 'item_ids' | 'expected_turn_id'> = {}, id = createClientId()) {
    if (!ready.value || (action === 'steer' && !canSteer.value) || (action==='resume' && !canResume.value)) return false
    const target = action === 'steer' && recovery ? recovery.target() : ''
    if (data.expected_turn_id && target !== data.expected_turn_id) return false
    const command: Command = {type:'message_queue', session_id:session.value, action, version:version.value,
      request_id:id, ...data, ...(data.content ? { item_id:data.item_id || createClientId() } : {}),
      ...(target ? {expected_turn_id:target}:{}), ...(recovery ? {daemon_id:recovery.host()}:{})}
    error.value = ''
    pending.value = command
    clearTimeout(timer)
    if (!send(command)) {
      pending.value = undefined
      error.value = failureFor(command)
      return false
    }
    timer = setTimeout(() => { if (pending.value) refresh() }, 5000)
    return true
  }

  function move(id: string, offset: number) {
    const ids = items.value.filter(item => item.state === 'pending').map(item => item.id)
    const index = ids.indexOf(id)
    if (index < 0 || !ids[index + offset]) return
    ids.splice(index, 1)
    ids.splice(index + offset, 0, id)
    submit('reorder', {item_ids: ids})
  }

  // A single Vue update can revoke and restore readiness (e.g. metadata
  // replacement). Watching only the final booleans loses that transition,
  // leaving a cleared request map without a corresponding new read.
  const generation = ref(0)
  watch([scope, session], () => {
    generation.value++
    clearTimeout(timer)
    items.value = []
    version.value = -1
    minimumVersion = 0
    reads.clear()
    fresh.value = false
    lookupSupported.value = false
    blocked.value = error.value = ''
    pending.value = undefined
  }, {flush:'sync'})
  watch([enabled,online],()=>{
    fresh.value=false
    lookupSupported.value=false
    reads.clear()
    generation.value++
  },{flush:'sync'})
  watch(generation,refresh,{immediate:true,flush:'post'})
  watch(unresolved,(records,old)=>{
    if (records.some(d=>!old.some(o=>o.request===d.request) && d.request!==pending.value?.request_id)) refresh()
  },{flush:'post'})
  onScopeDispose(() => clearTimeout(timer))
  return { visible, blocked, ready, recoveryVerified, canResume, canSteer, lookupSupported, error, pending, receive, submit, move, refresh, observeStopVersion, unresolved, version }
}
