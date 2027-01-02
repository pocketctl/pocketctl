import { projectShareEvents, type ShareEvent } from './model.js'

// Public links include legacy unselected shares. Reassemble streams before
// reducing them to display text. Never send the original record to the reader.
export function publicText(text: string) {
  const lines: string[] = []
  let fence = '',
    diff = false
  for (const line of text.split('\n')) {
    const block = line
      .replace(/^(?:\s*>)+\s*/, '')
      .trimStart()
      .replace(/^(?:[-+*]|\d+\.)\s+/, '')
    const mark = block.match(/^\s*(`{3,}|~{3,})\s*(diff|patch)?/i)
    if (fence) {
      if (mark && mark[1][0] === fence) fence = ''
      continue
    }
    if (mark?.[2]) {
      fence = mark[1][0]
      continue
    }
    if (/^(?:diff --git |@@ |---\s+\S|\+\+\+\s+\S|\*\*\* (?:Begin Patch|Update File:|Add File:))/.test(block))
      diff = true
    if (diff) {
      if (!line.trim()) diff = false
      continue
    }
    lines.push(line)
  }
  return lines
    .join('\n')
    .replace(/!?\[([^\]\n]{0,1024})\]\([^\n]{0,4096}?\)/g, '$1')
    .replace(
      /(?:[?&]|\b)(?:x-(?:oss|amz|goog)-\S+|signature|sig|token|access_token|ossaccesskeyid|credential)=[^\s&]*/gi,
      '',
    )
    .replace(/\b(?:[a-z0-9-]{1,63}\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+)\b[^\s]*/gi, '')
    .replace(/^\s{0,3}\[[^\]\n]{1,1024}\]:[^\n]*/gm, '')
    .replace(/<[^<>\n]{1,4096}>/g, '')
    .replace(
      /(?:\b[a-z][a-z0-9+.-]{0,30}:\/\/|(?:file|data|vscode|javascript|mailto|sandbox):|www\.|[a-z]:[\\/]|(?:^|[\s([`"'=])(?:~?\/|\.\.?\/))[^ \t\r\n，。；、<>]*/gi,
      ' ',
    )
    .replace(/[^\s()[\]<>]+/g, (word) => (/[\\/]/.test(word) ? '' : word))
    .replace(/\b[0-9a-f]{64}\b/gi, '')
}
export function publicEvents(source: ShareEvent[], continuation = false): ShareEvent[] {
  const safe: ShareEvent[] = []
  for (const [index, turn] of projectShareEvents(source, continuation).entries()) {
    for (const item of turn.items) {
      const row = item.records[0]
      if (!row || item.incomplete || item.continuation) continue
      if (item.kind === 'user' || item.kind === 'agent') {
        const text = publicText(item.text)
        if (!text.trim()) continue
        safe.push({
          id: String(row.id),
          created_at: row.created_at,
          event_type: item.kind === 'user' ? 'user_text' : 'agent_text',
          payload: { text, turn_id: String(index), streaming: !!item.incomplete },
        })
      }
    }
  }
  return safe
}
