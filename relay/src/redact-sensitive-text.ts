// Keep share previews and optional model egress on the same masking policy.
export type Match = { original: string; replacement: string }
const patterns: [RegExp,string][] = [
  [/\b(?:Bearer\s+[\w.~+/-]+=*|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{5,})/gi, '密钥'],
  [/(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization)["']?\s*[:=]\s*["']?[^"'\s,;&}\]]+/gi, '密钥'],
  [/[\w.+-]{1,128}@[\w.-]{1,253}\.[a-z]{2,63}\b/gi, '邮箱'],
  [/(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)/g, '手机号'],
  [/(?:\/(?:Users|home)\/|[a-z]:\\+Users\\+|~\/)[^"'\s，。；、<>)]+/gi, '本机路径'],
]
export function redact(text: string, matches?: Match[]) {
  for (const [pattern, label] of patterns) text = text.replace(pattern, original => {
    const replacement = `[${label}已隐藏]`
    matches?.push({original, replacement})
    return replacement
  })
  return text
}
