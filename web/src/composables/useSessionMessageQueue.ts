import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { createClientId } from '../utils/clientId'

type Item = { id: string; content: string; state: 'pending' | 'dispatching' | 'running' | 'unknown' | 'failed' }
type Action = 'enqueue' | 'steer' | 'cancel' | 'resume' | 'reorder'
type Command = {
  type: 'message_queue'; session_id: string; action: Action; request_id: string
  version: number; content?: string; item_id?: string; item_ids?: string[]
}

// Keep the original draft editable until the server has acknowledged its ID.
// Only retry a submission with the same ID. Never replay a versioned edit.
export function useSessionMessageQueue(
  session: Ref<string>, scope: Ref<string>, enabled: Ref<boolean>, online: Ref<boolean>,
  draft: Ref<string>, send: (message: Record<string, unknown>) => boolean,
) {
  const items = ref<Item[]>([])
  const version = ref(-1)
  const blocked = ref('')
  const error = ref('')
  const pending = ref<Command>()
  let readId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const visible = computed(() => items.value.filter(item => item.state !== 'running'))
  const ready = computed(() => enabled.value && online.value && !pending.value && version.value >= 0)
  const canResume = computed(() => ready.value && !items.value.some(item => !['pending', 'failed'].includes(item.state)))
  const canSteer = computed(() => ready.value && !blocked.value && !items.value.some(item => ['dispatching', 'unknown'].includes(item.state)))

  function refresh() {
    clearTimeout(timer)
    readId = undefined
    if (!enabled.value || !online.value) return
    const request = pending.value
    if (request?.content) send(request)
    else {
      // A reconnect can interrupt an edit. Reconcile it without replaying it.
      if (request) {
        pending.value = undefined
        error.value = 'session.queue.checking'
      }
      readId = createClientId()
      if (!send({type:'message_queue', action:'read', session_id:session.value, request_id:readId})) {
        readId = undefined
        error.value = 'session.queue.read_failed'
      }
    }
    // A read may be lost on reconnect. Once synchronized the Relay broadcasts changes.
    if (version.value < 0 || request?.content) timer = setTimeout(refresh, 5000)
  }

  function receive(msg: any) {
    if (!enabled.value || msg.session_id !== session.value) return
    const request = pending.value
    const matches = request && msg.request_id === request.request_id
    const isRead = readId !== undefined && msg.request_id === readId
    // Unsolicited snapshots have no request ID. An old reply cannot supersede
    // a newer refresh or acknowledge a draft from another request.
    if (msg.request_id && !matches && !isRead) return
    if (msg.error) {
      if (isRead) {
        readId = undefined
        clearTimeout(timer)
        error.value = 'session.queue.read_failed'
        return
      }
      if (!matches) return
      if (request.content && ['daemon_offline','queue_result_unknown'].includes(msg.error)) {
        error.value = 'session.queue.checking'
        return
      }
      pending.value = undefined
      error.value = msg.error === 'queue_changed' ? 'session.queue.changed' : failureFor(request)
      clearTimeout(timer)
      if (msg.error === 'queue_changed') refresh()
      return
    }
    if (!Number.isSafeInteger(msg.version) || msg.version < 0 || !Array.isArray(msg.items)) return
    if (msg.version >= version.value) {
      items.value = msg.items
      version.value = msg.version
      blocked.value = msg.blocked || ''
      // The Relay can broadcast a fresh snapshot before the read reply.
      if (!request && (readId || error.value === 'session.queue.read_failed')) error.value = ''
      readId = undefined
    }
    if (matches) {
      if (request.content && request.content === draft.value) draft.value = ''
      pending.value = undefined
      error.value = ''
    }
    if (!pending.value) clearTimeout(timer)
  }

  function failureFor(command: Command) {
    return command.content ? 'session.queue.submit_failed' : 'session.queue.failed'
  }

  function submit(action: Action, data: Pick<Command, 'content' | 'item_id' | 'item_ids'> = {}) {
    if (!ready.value || (action === 'steer' && !canSteer.value)) return
    const id = createClientId()
    const command: Command = {type:'message_queue', session_id:session.value, action, version:version.value,
      request_id:id, ...data, ...(data.content ? { item_id:id } : {})}
    error.value = ''
    readId = undefined
    pending.value = command
    clearTimeout(timer)
    if (!send(command)) {
      pending.value = undefined
      error.value = failureFor(command)
      return
    }
    timer = setTimeout(() => {
      if (!pending.value) return
      if (!pending.value.content) pending.value = undefined
      error.value = 'session.queue.checking'
      refresh()
    }, 5000)
  }

  function move(id: string, offset: number) {
    const ids = items.value.filter(item => item.state === 'pending').map(item => item.id)
    const index = ids.indexOf(id)
    if (index < 0 || !ids[index + offset]) return
    ids.splice(index, 1)
    ids.splice(index + offset, 0, id)
    submit('reorder', {item_ids: ids})
  }

  watch([scope, session], () => {
    clearTimeout(timer)
    items.value = []
    version.value = -1
    readId = undefined
    blocked.value = error.value = ''
    pending.value = undefined
  }, {flush:'sync'})
  watch([scope, session, enabled, online], refresh, {immediate:true})
  onScopeDispose(() => clearTimeout(timer))
  return { visible, blocked, ready, canResume, canSteer, error, pending, receive, submit, move, refresh }
}
