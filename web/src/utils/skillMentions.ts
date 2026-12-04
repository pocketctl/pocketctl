import type { CommandItem } from '../composables/useWebSocket'

export type SkillMentionItem = CommandItem & { id: string }

// Keep the mention boundaries in step with the daemon. Catalog names may include spaces and punctuation.
const blockedBeforeSkill = /[A-Za-z0-9_$\\]/
const blockedAfterSkill = /[A-Za-z0-9_:-]/
const controlCharacter = /[\u0000-\u001f\u007f-\u009f]/

export function skillMentionItems(commands: CommandItem[]): SkillMentionItem[] {
  return commands.filter((item): item is SkillMentionItem =>
    item.kind === 'skill' && !!item.id && !!item.name.trim() && !controlCharacter.test(item.name))
}

function canStartSkill(draft: string, marker: number) {
  return !blockedBeforeSkill.test(draft.charAt(marker - 1)) && draft.charAt(marker + 1) !== '$'
}

export function skillMentionNames(draft: string, names: string[]): Set<string> {
  const matches = new Set<string>()
  for (let marker = draft.indexOf('$'); marker >= 0; marker = draft.indexOf('$', marker + 1)) {
    if (!canStartSkill(draft, marker)) continue
    const start = marker + 1
    let longest = ''
    for (const name of names) {
      if (name.length > longest.length && draft.startsWith(name, start)
        && !blockedAfterSkill.test(draft.charAt(start + name.length))) longest = name
    }
    if (!longest) continue
    matches.add(longest)
    marker += longest.length
  }
  return matches
}

export function skillMentionAtCaret(draft: string, caret: number, names: string[]) {
  for (let start = draft.indexOf('$'); start >= 0 && start < caret; start = draft.indexOf('$', start + 1)) {
    if (!canStartSkill(draft, start)) continue
    const suffix = draft.slice(start + 1)
    const basic = suffix.match(/^[A-Za-z0-9_][A-Za-z0-9_:-]*/)?.[0] ?? ''
    if (/^[0-9]/.test(basic) && !names.some(name => name.toLowerCase().startsWith(basic.toLowerCase()))) continue
    let length = basic.length
    for (const name of names) {
      let shared = 0
      while (shared < suffix.length && shared < name.length
        && suffix[shared]!.toLowerCase() === name[shared]!.toLowerCase()) shared++
      // A match that stops inside a different word must leave that word alone.
      if (blockedAfterSkill.test(suffix.charAt(shared))) continue
      if (shared < name.length && caret <= start + 1 + suffix.slice(0, shared).trimEnd().length) {
        shared = suffix.slice(0, shared).trimEnd().length
      }
      length = Math.max(length, shared)
    }
    const end = start + 1 + length
    if (caret <= end) return { start, end, query: draft.slice(start + 1, caret) }
  }
  return null
}
