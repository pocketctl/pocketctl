// Test-only adapter. Never forward a token, cookie or request body.
import { reconcile } from '../src/board/reconcile'
import { rows } from '../src/board/model'
import { boardSource } from '../src/board/source'
import { workspaceReader } from '../src/board/workspace'
const transport = window.fetch.bind(window)
export function round41(mode: () => string, actor = 1) {
  if (location.hostname !== '127.0.0.1') throw Error('loopback only')
  const get = (path: string) =>
    transport('/fixture/' + encodeURIComponent(mode()) + path, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    })
  window.fetch = async (url, init) => {
    if (init?.method && init.method !== 'GET') throw Error('read only')
    const u = new URL(String(url), location.href)
    return get(u.pathname + u.search)
  }
  const json = async (path: string) => {
    const res = await get(path)
    if (!res.ok) throw Object.assign(Error(), { status: res.status })
    return res.json()
  }
  const source = boardSource(
    () => json('/grant'),
    () => actor,
    {
      workspace: () => workspaceReader({ list: () => json('/bindings'), check: () => json('/snapshot') }),
      links: () => json('/links'),
      personalTiming: (_, id) => json('/timing/' + encodeURIComponent(id)),
    },
  )

  // Optional, sample-only console comparison. No additional reads.
  if (!new URLSearchParams(location.search).has('audit')) return source
  return {
    ...source,
    async read(expanded?: string) {
      const before = mode()
      const snapshot = await source.read(expanded)
      const main = rows(snapshot).find((r) => r.meter?.session_id === 'sample-main')
      if (main && mode() === before && before === 'normal') {
        const expected: Record<string, string | number | null> = {
          'send-0/create': 'create-0',
          'send-1/create': 'create-1',
          'send-0/phase': 'accepted',
          'send-1/phase': 'accepted',
          'send-1/opinion': 'confirmed',
          'first/event': '51',
          'second/event': '52',
          nativeTools: null,
          created: 2,
          delivered: 2,
          received: 1,
          opinions: 1,
          read: 1,
          adopted: null,
          turns: 2,
          finishedMs: 40000,
          spanMs: 30000,
          resolvedMs: 5000,
          tools: null,
          total: '100',
          input: '80',
          output: '20',
          cacheRead: '10',
          cacheCreate: null,
          cost: null,
        }
        for (const repo of ['api', 'web']) {
          const key = 'two-repos/' + repo + '/'
          expected[key + 'tree'] = 'clean'
          expected[key + 'request'] = 'req-' + repo
          expected[key + 'invocation'] = 'inv-' + repo
          expected[key + 'action'] = 'act-' + repo
          expected[key + 'call'] = 'git-' + repo
          expected[key + 'tool'] = 'passed'
          expected[key + 'check'] = 'missing'
        }
        console.info('R41-AUDIT', JSON.stringify(reconcile(main, expected)))
      }
      return snapshot
    },
  }
}
