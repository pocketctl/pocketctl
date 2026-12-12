import type { TeamApprovalState, TeamPrivateInteraction, TeamSharedApproval } from '../types/team'

export type ApprovalCard =
  | { owner: TeamPrivateInteraction; shared?: never }
  | { shared: TeamSharedApproval; owner?: never }

export function approvalState(card: ApprovalCard): TeamApprovalState {
  if (!card.owner) return card.shared.state
  const item = card.owner
  if (item.shared_state) return item.shared_state
  if (item.state === 'open' || item.state === 'snoozed') return 'pending'
  return item.state === 'result_unknown' ? 'unknown' : item.state
}

export function settled(card: ApprovalCard) {
  return ['allowed', 'rejected', 'timed_out', 'expired', 'resolved'].includes(approvalState(card))
}

// A shared status is immutable and can outlive its request. Only an exact
// receipt clears it, and a second unresolved request keeps the same call waiting.
export function ownerWaitSettled(cards: ApprovalCard[], callID: string, eventID: string): boolean {
  let matched = false
  for (const card of cards) {
    const item = card.owner ?? card.shared
    if (item.call_id !== callID) continue
    if (!settled(card)) return false
    if (item.event_id === eventID) matched = true
  }
  return matched
}

export function approvalGroups(cards: ApprovalCard[]) {
  const groups: { id: string; first: ApprovalCard; history: boolean; cards: ApprovalCard[]; call?: string | null }[] = []
  for (const card of cards) {
    const item = card.owner ?? card.shared
    const id = card.owner?.item_id ?? card.shared!.event_id
    const previous = groups.at(-1)
    if (previous?.history && item.call_id && previous.call === item.call_id && settled(card)) {
      previous.cards.push(card)
    } else {
      groups.push({ id, first: card, call: item.call_id, history: settled(card), cards: [card] })
    }
  }
  return groups
}

export function decisionReason(item: TeamPrivateInteraction) {
  let input = item.context.input
  if (typeof input === 'string' && input.trimStart().startsWith('{')) {
    try { input = JSON.parse(input) } catch { /* Unstructured previews have no separate reason. */ }
  }
  const reason = input && typeof input === 'object' && 'description' in input ? input.description : null
  return item.context.description || (typeof reason === 'string' ? reason : '') || item.context.tool
}
