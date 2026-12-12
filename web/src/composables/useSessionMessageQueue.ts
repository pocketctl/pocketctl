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
  let timer: ReturnType<typeof setTimeout> | undefined
  const visible = computed(() => items.value.filter(item => item.state !== 'running'))
  const ready = computed(() => enabled.value && online.value && !pending.value && version.value >= 0)
  const canResume = computed(() => ready.value && !items.value.some(item => !['pending', 'failed'].includes(item.state)))
  const canSteer = computed(() => ready.value && !blocked.value && !items.value.some(item => ['dispatching', 'unknown'].includes(item.state)))

  function refresh() {
    clearTimeout(timer)
    if (!enabled.value || !online.value) return
    const request = pending.value
    if (request?.content) send(request)
    else send({type:'message_queue', action:'read', session_id:session.value, request_id:createClientId()})
    // A read may be lost on reconnect. Once synchronized the Relay broadcasts changes.
    if (version.value < 0 || request?.content) timer = setTimeout(refresh, 5000)
  }

  function receive(msg: any) {
    if (!enabled.value || msg.session_id !== session.value) return
    const request = pending.value
    const matches = request && msg.request_id === request.request_id
    if (msg.error) {
      if (request && !matches) return
      if (matches && request.content && ['daemon_offline','queue_result_unknown'].includes(msg.error)) {
        error.value = 'session.queue.checking'
        return
      }
      pending.value = undefined
      error.value = msg.error === 'queue_changed' ? 'session.queue.changed' : 'session.queue.failed'
      clearTimeout(timer)
      if (msg.error === 'queue_changed') refresh()
      return
    }
    if (!Number.isInteger(msg.version) || !Array.isArray(msg.items)) return
    if (msg.version >= version.value) {
      items.value = msg.items
      version.value = msg.version
      blocked.value = msg.blocked || ''
    }
    if (matches) {
      if (request.content && request.content === draft.value) draft.value = ''
      pending.value = undefined
      error.value = ''
    }
    if (!pending.value) {
      clearTimeout(timer)
      if (error.value === 'session.queue.checking') error.value = ''
    }
  }

  function submit(action: Action, data: Pick<Command, 'content' | 'item_id' | 'item_ids'> = {}) {
    if (!ready.value || (action === 'steer' && !canSteer.value)) return
    const id = createClientId()
    const command: Command = {type:'message_queue', session_id:session.value, action, version:version.value,
      request_id:id, ...data, ...(data.content ? { item_id:id } : {})}
    error.value = ''
    pending.value = command
    clearTimeout(timer)
    if (!send(command)) {
      pending.value = undefined
      error.value = 'session.queue.failed'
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
    blocked.value = error.value = ''
    pending.value = undefined
  }, {flush:'sync'})
  watch([scope, session, enabled, online], refresh, {immediate:true})
  onScopeDispose(() => clearTimeout(timer))
  return { visible, blocked, ready, canResume, canSteer, error, pending, receive, submit, move, refresh }
}
