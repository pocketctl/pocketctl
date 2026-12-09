import type { TeamMessageTargetMode } from '../types/team'

export interface TeamMention {
  id: string
  kind: 'member' | 'agent' | 'question' | 'all'
  token: string
  start: number
}

// Only selections made from the roster carry routing information. Edits inside
// a selected name turn it back into ordinary text.
export function moveTeamMentions(mentions: TeamMention[], before: string, after: string, caret: number): TeamMention[] {
  if (!mentions.length || before === after) return mentions
  let prefix = 0
  while (prefix < caret && prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let oldEnd = before.length
  let newEnd = after.length
  while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  return mentions.flatMap(mention => {
    if (mention.start + mention.token.length <= prefix) return [mention]
    if (mention.start >= oldEnd) return [{ ...mention, start: mention.start + newEnd - oldEnd }]
    return []
  })
}

export function teamMentionTarget(mentions: TeamMention[]): { mode: TeamMessageTargetMode; offerIDs: string[] } {
  const agents = mentions.filter(mention => mention.kind !== 'member')
  const first = agents[0]
  const mode = !first ? 'discussion' : first.kind === 'question' ? 'readonly_offer' : first.kind === 'all' ? 'all' : 'offers'
  return { mode, offerIDs: [...new Set(agents.filter(m => m.kind !== 'all').map(m => m.id))] }
}
