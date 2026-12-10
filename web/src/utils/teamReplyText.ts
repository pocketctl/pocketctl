// Shared replies can contain a serialized tool transcript from older providers.
// Recognize its envelope, so ordinary answers discussing tools stay readable.
export function teamReplyText(content: string): string {
  const text = content.trim()
  if (!text) return content
  if (/^(?:mcp__[^\s]+__)?webReader[ \t]*(?:\r?\n|[ :·-]+)\s*input\b/i.test(text)) {
    return text.match(/\n\s*(?:#{1,6}\s*)?(?:结论|总结|最终答复|conclusion|final answer)(?:\s*[:：]\s*|\s*\n)([\s\S]*)$/i)?.[1]?.trim() ?? ''
  }
  if (!text.startsWith('{') && !text.startsWith('[') && !text.startsWith('```json')) return content
  try {
    const json = JSON.parse(text.replace(/^```json\s*|\s*```$/g, ''))
    const toolBlock = (v: any) => v && typeof v === 'object' &&
      (['tool_use', 'tool_call', 'tool_result'].includes(v.type) || (typeof (v.tool ?? v.name) === 'string' && ('input' in v || 'output' in v)))
    const blocks = Array.isArray(json) ? json : json?.content
    if (toolBlock(json) || (Array.isArray(blocks) && blocks.some(toolBlock))) {
      for (const value of [json.conclusion, json.summary]) if (typeof value === 'string') return value.trim()
      return Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''
    }
    if (json?.publish_scope === 'team' && typeof json.summary === 'string') return json.summary
  } catch { /* Plain prose, code examples, or an incomplete response. */ }
  return content
}
