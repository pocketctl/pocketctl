import { clearPersonalSessionDrafts } from '../composables/useScopedSessionState'
import { personalReadCache } from './personalReadCache'
import { draftScope, draftStore } from './sessionDraftStore'
import { forgetSessionReceipts } from './sessionReceiptJournal'

// Derive the same normalized owner as the editor from the authenticated
// cache ticket. Never use the account restored from local storage alone.
export function personalDraftOwner(userId?: number) {
  const ticket = personalReadCache.ticket()
  if (!userId || !ticket.scope || !personalReadCache.valid(ticket)) return
  const [origin,user] = JSON.parse(ticket.scope)
  const split = origin.indexOf('|')
  if (split < 0 || user !== userId) return
  return draftScope(origin.slice(0,split),origin.slice(split+1),user,'','')
}

export async function purgePersonalSessions(owner: string, sessions: Set<string>, daemons: Iterable<string>) {
  const hosts = forgetSessionReceipts(owner,sessions)
  for (const host of daemons) hosts.add(host)
  clearPersonalSessionDrafts(owner,sessions)
  await Promise.all([
    draftStore.removeSessions(owner,sessions,hosts),
    personalReadCache.evict('navigation'),
    personalReadCache.evict('history'),
  ])
}
