import { ref, watch } from 'vue'
import { useAuth } from './useAuth'
import { useWebSocket } from './useWebSocket'

let nextRequest = 0

// A body belongs only to the open card. Never attach it to a cached timeline
// row or retain a listener on every collapsed group.
export function useToolOutput(session: () => string | undefined, selected: () => any) {
  const output = ref('')
  const state = ref<'idle' | 'loading' | 'error' | 'denied'>('idle')
  const attempt = ref(0)
  const retry = () => { attempt.value++ }

  watch([session, () => selected()?.output_ref, () => selected()?.call_id, () => selected()?.tool, attempt], (_, __, cleanup) => {
    state.value = 'idle'
    output.value = ''
    const sessionId = session()
    const message = selected()
    const reference = message?.output_ref
    if (!sessionId || !reference || message.output) return
    if (reference.session_id !== sessionId || message.tool !== reference.tool ||
        !message.call_id || message.type !== 'tool_call') {
      state.value = 'denied'
      return
    }

    const { user } = useAuth()
    const { connected, send, onEvent } = useWebSocket()
    const owner = user.value?.id
    if (!owner || !connected.value) {
      state.value = 'error'
      return
    }
    const requestId = 'tool-output-' + (++nextRequest)
    state.value = 'loading'
    const timer = setTimeout(() => { state.value = 'error' }, 10000)
    const deny = () => {
      clearTimeout(timer)
      state.value = 'denied'
      output.value = ''
    }
    const unwatch = watch(() => user.value?.id, deny, { flush: 'sync' })
    const off = onEvent((event: any) => {
      if (event.session_id !== sessionId) return
      if (event.type === 'session_deleted' || event.type === 'session_access_revoked' ||
          (event.type === 'error' && event.code === 'session_access_denied')) {
        deny()
        return
      }
      if (state.value !== 'loading' || event.request_id !== requestId || user.value?.id !== owner ||
          session() !== sessionId || selected()?.output_ref !== reference) return
      if (event.type === 'error' && event.operation === 'get_tool_output') {
        clearTimeout(timer)
        state.value = 'error'
        return
      }
      if (event.type !== 'tool_output_detail' || event.call_id !== message.call_id ||
          (!event.error && event.version !== reference.version)) return
      clearTimeout(timer)
      if (event.error || typeof event.output !== 'string' || new TextEncoder().encode(event.output).length !== reference.bytes) {
        state.value = 'error'
        return
      }
      output.value = event.output
      state.value = 'idle'
    })
    cleanup(() => { clearTimeout(timer); off(); unwatch() })
    if (!send({ type: 'get_tool_output', session_id: sessionId, request_id: requestId,
      call_id: message.call_id, output_ref: reference })) {
      clearTimeout(timer)
      state.value = 'error'
    }
  }, { immediate: true })

  return { output, state, retry }
}
