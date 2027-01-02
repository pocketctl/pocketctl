import { computed, watch } from 'vue'
import { useAttentionInbox } from './useAttentionInbox'
import type { AttentionActionID, AttentionInboxKind } from '../types/attentionInbox'

export function useInteractionDecision(
  props: { sessionId?: string; message: any; disabled?: boolean },
  kind: AttentionInboxKind,
) {
  const target = computed(() => props.sessionId && props.message.request_id && props.message.status === 'pending'
    ? { sessionId: props.sessionId, kind, requestId: String(props.message.request_id),
        ...(props.message.turn_id && {turn:props.message.turn_id}),
        ...(props.message.reading_event_id && {eventKey:props.message.reading_event_id}) }
    : undefined)
  const decision = computed(() => target.value ? useAttentionInbox().decision(target.value) : undefined)
  function verify() {
    if (target.value) void useAttentionInbox().verify(target.value)
  }
  watch(target, verify, { immediate: true })
  const notice = computed(() => {
    if (target.value && props.message.resultUnknown && decision.value?.phase !== 'handled') return 'interaction.check_result'
    switch (decision.value?.phase) {
      case 'syncing': return 'interaction.syncing'
      case 'unknown': return decision.value.item?.state === 'submitting' ? 'continuity.submitting' : 'interaction.check_result'
      case 'handled': return decision.value.item?.resolution?.reason === 'resolved_elsewhere'
        ? 'approval.resolved_elsewhere' : 'interaction.handled'
      default: return ''
    }
  })
  function permits(action: AttentionActionID) {
    if (!props.sessionId) return true
    const current = decision.value
    return current?.phase === 'detail' || (current?.phase === 'actions' &&
      !!current.item?.allowed_actions.some(option => option.id === action))
  }
  function dispatch(action: AttentionActionID, legacy: () => void, answers?: string[][]) {
    if (props.disabled || props.message.submitting || props.message.resultUnknown || !permits(action)) return
    if (!props.sessionId) return legacy()
    if (!target.value) return
    const store = useAttentionInbox()
    const current = decision.value
    if (current?.phase === 'detail' && store.beginDetail(target.value)) legacy()
    else if (current?.phase === 'actions' && current.item) void store.submit(current.item.item_id, action, answers)
  }
  return { decision, notice, verify, permits, dispatch }
}
