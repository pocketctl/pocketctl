import type { AttentionInboxItem } from '../types/attentionInbox'

// Only these (kind, title) pairs are supplied by the Inbox projector.
// Never translate event text, question headers, option labels or session titles.
export function attentionTitle(
  item: Pick<AttentionInboxItem, 'kind' | 'title'> & Partial<Pick<AttentionInboxItem, 'state'>>,
  t: (key: string) => string,
): string {
  const active = !item.state || item.state === 'open'
  if (!active && item.kind === 'question' && item.title === 'Answer required') return t('attention.kind_question')
  if (!active && item.kind === 'approval' && item.title === 'Approval required') return t('attention.kind_approval')
  if (item.kind === 'approval' && item.title === 'Approval required') return t('attention.approval_required')
  if (item.kind === 'question' && item.title === 'Answer required') return t('attention.answer_required')
  return item.title
}
