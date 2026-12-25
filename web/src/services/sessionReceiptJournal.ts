// This short-lived journal only stores correlation IDs. Protected pending
// submissions live independently in DraftStore and do not expire with this list.
interface PendingReceipt {
  session: string
  id: string
  at: number
}
const prefix = 'pocketctl-session-receipts:'
const maxAge = 24 * 60 * 60 * 1000
const maxEntries = 60

function read(scope: string): PendingReceipt[] | null {
  try {
    const rows: PendingReceipt[] = JSON.parse(sessionStorage.getItem(prefix + scope) || '[]')
    return rows.filter(row => typeof row.session === 'string' && typeof row.id === 'string'
      && row.at <= Date.now() && Date.now() - row.at < maxAge)
  } catch {
    return null
  }
}

function write(scope: string, entries: PendingReceipt[]) {
  try {
    if (entries.length) sessionStorage.setItem(prefix + scope, JSON.stringify(entries.slice(-maxEntries)))
    else sessionStorage.removeItem(prefix + scope)
    return true
  } catch { return false }
}

export function rememberReceipt(scope: string, session: string, id: string) {
  const rows = read(scope)
  return rows !== null && write(scope, [...rows.filter(row => row.id !== id), { session, id, at: Date.now() }])
}

export function pendingReceiptIds(scope: string, session: string) {
  return (read(scope) ?? []).filter(row => row.session === session).map(row => row.id)
}

export function forgetReceipts(scope: string, ids: Set<string>) {
  const rows = read(scope)
  return rows !== null && write(scope, rows.filter(row => !ids.has(row.id)))
}

export function moveReceipts(scope: string, from: string, to: string) {
  const rows = read(scope)
  return rows !== null && write(scope, rows.map(row => row.session === from ? { ...row, session: to } : row))
}

export function clearReceiptJournals() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key)
    }
  } catch { /* Storage may be disabled. */ }
}

// A stop is private to this tab. Persist only the original target and request
// so reloading can query the same turn without repeating the interrupt.
export function storeStopIntent(scope:string, value?:{request:string;target:string}) {
  if (!scope) return
  try {
    const key = prefix + 'stop:' + scope
    if (!value) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key,JSON.stringify({request:value.request,target:value.target}))
  } catch { /* The current page retains the intent. */ }
}
export function readStopIntent(scope:string):{request:string;target:string}|undefined {
  if (!scope) return
  try {
    const item = JSON.parse(sessionStorage.getItem(prefix + 'stop:' + scope) || 'null')
    if (typeof item?.request === 'string' && item.request && typeof item.target === 'string' && item.target)
      return {request:item.request,target:item.target}
  } catch { /* Missing or disabled session storage. */ }
}

// Return the known hosts as hints for encrypted drafts written before
// session indexing. Session storage is private to each tab.
export function forgetSessionReceipts(owner: string, sessions: Set<string>) {
  const hosts = new Set<string>()
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (!key?.startsWith(prefix)) continue
      const stop = key.startsWith(prefix + 'stop:')
      const scope = key.slice(prefix.length + (stop ? 5 : 0))
      if (!scope.startsWith('[')) continue
      try {
        const [http,ws,user,host,session] = JSON.parse(scope)
        if (JSON.stringify([http,ws,user,'','']) !== owner || !host) continue
        hosts.add(host)
        if (stop) {
          if (sessions.has(session)) sessionStorage.removeItem(key)
        } else {
          const entries = read(scope)
          if (entries) write(scope,entries.filter(item => !sessions.has(item.session)))
        }
      } catch { /* Ignore malformed scopes without skipping other hosts. */ }
    }
  } catch { /* Session storage may be disabled. */ }
  return hosts
}
