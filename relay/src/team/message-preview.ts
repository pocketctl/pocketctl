// Public list presentation only. Keep the original Event bytes unchanged for
// the timeline, copying, references and audit history.
export function teamMessagePreview(content: string | null, kind: string | null): string | null {
  if (content === null) return null
  let preview = content
  if (kind === 'agent_message') {
    preview = withoutBuiltInTranscript(content)
    if (!preview.trim()) return null
    try {
      const json = preview.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trimEnd()
      const value = JSON.parse(json)
      if (value && typeof value.summary === 'string' && value.summary.trim()) preview = value.summary
    } catch { /* Ordinary prose and unfinished streams retain their public content. */ }
  }
  return preview.replace(/\s+/g, ' ').trim().slice(0, 240)
}

// Match the provider's Markdown envelope only after joining streamed fragments.
// A tool result may contain more than one output. Keep only an explicit answer.
function withoutBuiltInTranscript(content: string): string {
  if (!content.includes('Built-in Tool:') || content.trimStart().startsWith('```')) return content
  const header = /\*\*[^*\r\n]{0,32}Built-in Tool:[ \t]*[\w.:-]+\*\*\s*\*\*Input:\*\*\s*\x60{3}json/g
  let end = -1
  while (header.test(content)) end = header.lastIndex
  if (end < 0) return content
  // Quoted JSON values and code fences can contain example answer headings.
  // Only a heading outside those values, after the final output, is a reply.
  const inputEnd = content.indexOf('```', end)
  if (inputEnd < 0) return ''
  const tail = content.slice(inputEnd + 3)
  const tokens = /\x60{3}[\s\S]*?(?:\x60{3}|$)|"(?:\\.|[^"\\\r\n])*"|\*\*Output:\*\*|\*\*(?:总结|结论|最终答复|conclusion|final answer)(?:\*\*|[：:])/gi
  let sawOutput = false
  let answer = -1
  for (const match of tail.matchAll(tokens)) {
    if (!match[0].startsWith('**')) continue
    if (match[0].toLowerCase() === '**output:**') {
      sawOutput = true
      answer = -1
    } else if (sawOutput && answer < 0) answer = match.index
  }
  return answer < 0 ? '' : tail.slice(answer).trim()
}
