// Reports are private request/reply frames. Project only the documented
// scalar fields, even if a future daemon includes native metadata.
export function computerUseReport(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.generation !== 'string' || !/^[1-9]\d{0,19}$/.test(value.generation)) return null
  const pick = (name: string, choices: string[]) => {
    const field = value[name]
    return typeof field === 'string' && choices.includes(field) ? field : 'unknown'
  }
  const version = (v: unknown) => typeof v === 'string' && /^v?\d{1,8}(\.\d{1,10}){1,3}$/.test(v) ? v : 'unknown'
  const count = value.unpaired_results
  const plugin = pick('plugin', ['ready', 'starting', 'disabled', 'missing', 'failed'])
  const last = pick('last', ['desktop_pipe_failed','browser_host_unavailable','plugin_unavailable',
    'tool_failed','desktop_ok','chrome_ok','tool_ok','blocked','denied'])
  return {
    generation: value.generation, codex_version: version(value.codex_version),
    origin: pick('origin', ['terminal', 'project', 'recovery']),
    home: pick('home', ['match', 'different']), codex_home: pick('codex_home', ['default', 'custom', 'inherited']),
    profile: pick('profile', ['primary', 'additional']),
    plugin, plugin_version: version(value.plugin_version), last,
    desktop: pick('desktop', ['ok', 'unavailable']), chrome: pick('chrome', ['ok', 'unavailable']),
    unpaired_results: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0,
    can_retry: value.can_retry === true && value.home !== 'different' && value.origin !== 'recovery'
      && last !== 'blocked' && last !== 'denied' && (plugin === 'failed' || (plugin === 'ready' && last === 'desktop_pipe_failed')),
  }
}
