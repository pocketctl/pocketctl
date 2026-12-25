import { containsDraftCredential } from '../utils/sensitiveDraft'
import { personalReadCache } from './personalReadCache'

export interface Edit { version: string; text: string; skill?: string; reason?: string; savedAt?: number }
export interface Submission extends Edit {
  request: string
  kind: 'input' | 'enqueue' | 'steer'
  item?: string
  turn?: string
}
export interface Drafts { edit?: Edit; copies: Edit[]; pending: Submission[] }
interface Row { revision: string; iv?: Uint8Array<ArrayBuffer>; body?: ArrayBuffer; removed?: boolean }
const encode = (text: string) => new TextEncoder().encode(text)
const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256',encode(text)))
interface SessionIndex { members?: Uint8Array<ArrayBuffer>[]; removed?: boolean }

// Same database and transaction as the ciphertext. The index and its
// members are digests, never session names, host names or draft text.
async function sessionIndex(id: string) {
  if (!id.startsWith('[')) return null
  const [http, ws, user, , session] = JSON.parse(id)
  return digest(JSON.stringify([http,ws,user,'',session]))
}
export function draftScope(http: string, ws: string, user: number, daemon: string, session: string) {
  const relay = new URL(ws)
  return JSON.stringify([new URL(http).origin, relay.origin + relay.pathname, user, daemon, session])
}
// useAuth activates the cache with HTTP origin + "|" + the configured WS URL.
// A caller retaining a previous session key cannot use a fresh grant for it.
async function scopedGrant(ids: string[]) {
  const ticket = personalReadCache.ticket()
  if (!ticket.scope) throw new Error('draft storage locked')
  const [environment, user] = JSON.parse(ticket.scope)
  const split = environment.indexOf('|')
  if (split < 0) throw new Error('invalid draft scope')
  const http = environment.slice(0,split), ws = environment.slice(split+1)
  for (const id of ids) {
    const [, , , daemon, session] = JSON.parse(id)
    if (typeof daemon !== 'string' || !daemon || typeof session !== 'string' || !session
        || id !== draftScope(http,ws,user,daemon,session)) throw new Error('invalid draft scope')
  }
  return personalReadCache.draftGrant()
}
const request = <T>(req: IDBRequest<T>) => new Promise<T>((resolve,reject) => {
  req.onsuccess = () => resolve(req.result)
  req.onerror = () => reject(req.error)
})

export class DraftStore {
  private db?: Promise<IDBDatabase>
  constructor(private grant = scopedGrant) {}
  private open() {
    if (!this.db) {
      const req = indexedDB.open('pocketctl-personal-drafts-v1',1)
      req.onupgradeneeded = () => req.result.createObjectStore('sessions')
      this.db = request(req).catch(error => { this.db = undefined; throw error })
    }
    return this.db
  }
  // Deletion is authorized by the current session ledger. It must not
  // require a decryption grant, an open detail view or a known current host.
  async removeSessions(owner: string, sessions: Set<string>, hosts: Set<string>) {
    const [http,ws,user] = JSON.parse(owner)
    const db = await this.open()
    const groups = await Promise.all([...sessions].map(async session => {
      const index = await digest(JSON.stringify([http,ws,user,'',session]))
      // Pre-index rows can be addressed with an already known host. Even
      // unseen hosts are fenced by the session tombstone on every access.
      const legacy = await Promise.all([...hosts].map(host => digest(JSON.stringify([http,ws,user,host,session]))))
      return {index,legacy}
    }))
    await new Promise<void>((resolve,reject) => {
      const tx = db.transaction('sessions','readwrite'), table = tx.objectStore('sessions')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      for (const {index,legacy} of groups) {
        const check = table.get(index)
        check.onsuccess = () => {
          const group: SessionIndex | undefined = check.result
          for (const key of [...(group?.members ?? []), ...legacy]) table.delete(key)
          if (!group?.removed) table.put({removed:true},index)
        }
      }
    })
  }
  // Encrypt outside the write transaction. A compare-and-swap in IDB covers
  // every affected row (including both sides of a trusted rename).
  private async transact(ids: string[], update?: (states: Drafts[]) => void, removeFirst = false) {
    const { key, valid } = await this.grant(ids)
    const db = await this.open()
    const keys = await Promise.all(ids.map(digest))
    const groups = await Promise.all(ids.map(sessionIndex))
    for (let attempt = 0; attempt < 12; attempt++) {
      const store = db.transaction('sessions','readwrite').objectStore('sessions')
      const rows: (Row|undefined)[] = await Promise.all(keys.map(async (key,i) => {
        const index = groups[i]
        const row = request<Row|undefined>(store.get(key))
        if (!index) return row
        const [record,group] = await Promise.all([row,request<SessionIndex|undefined>(store.get(index))])
        if (group?.removed) {
          if (record) store.delete(key)
          throw new Error('session removed')
        }
        // Register older encrypted rows lazily as well as new writes.
        if (record && !group?.members?.some(member => indexedDB.cmp(member,key) === 0)) {
          store.put({members:[...(group?.members ?? []),key]},index)
        }
        return record
      }))
      const states: Drafts[] = await Promise.all(rows.map(async (row,i) => {
        if (row?.removed) throw new Error('session removed')
        if (!row) return {copies:[],pending:[]}
        if (!row.body || !row.iv) throw new Error('invalid draft record')
        const body = await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv,additionalData:keys[i]},key,row.body)
        return JSON.parse(new TextDecoder().decode(body))
      }))
      if (!valid()) throw new Error('identity changed')
      if (!update) {
        // Decryption runs outside the transaction. A deletion in another
        // tab must not return an already-decrypted draft to a late reader.
        if (rows[0]) {
          const table = db.transaction('sessions','readonly').objectStore('sessions')
          const latest = await request<Row|undefined>(table.get(keys[0]!))
          if (!latest || latest.removed) throw new Error('session removed')
          if (!valid()) throw new Error('identity changed')
          if (latest.revision !== rows[0].revision) continue
        }
        return states[0]!
      }
      update(states)
      const writes = await Promise.all(states.map(async (state,i): Promise<Row> => {
        const revision = crypto.randomUUID()
        if (!i && removeFirst) return {revision,removed:true}
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const body = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:keys[i]},key,encode(JSON.stringify(state)))
        return {revision,iv,body}
      }))
      const committed = await new Promise<boolean>((resolve,reject) => {
        const tx = db.transaction('sessions','readwrite'), table = tx.objectStore('sessions')
        let matches = true
        tx.oncomplete = () => resolve(matches)
        tx.onabort = () => reject(tx.error || new Error('draft transaction aborted'))
        const indexes: (SessionIndex|undefined)[] = []
        keys.forEach((id,i) => {
          const index = groups[i]
          if (index) {
            const guard = table.get(index)
            guard.onsuccess = () => {
              indexes[i] = guard.result
              if (guard.result?.removed) matches = false
            }
          }
          const check = table.get(id)
          check.onsuccess = () => {
            matches &&= check.result?.revision === rows[i]?.revision
            if (i !== keys.length-1 || !matches) return
            if (!valid()) { tx.abort(); return }
            try {
              keys.forEach((id,j) => {
                const index = groups[j], members = indexes[j]?.members ?? []
                if (index && !members.some(member => indexedDB.cmp(member,id) === 0)) {
                  table.put({members:[...members,id]},index)
                }
                table.put(writes[j],id)
              })
            } catch (error) {
              tx.abort()
              reject(error)
            }
          }
        })
      })
      if (!valid()) throw new Error('identity changed')
      if (committed) return states.at(-1)!
    }
    throw new Error('draft busy')
  }
  read(id: string) { return this.transact([id]) }
  edit(id: string, base: string, input: Edit, preserve = false) {
    if (containsDraftCredential(input.text)) return Promise.reject(new Error('private draft'))
    const value = {...input,savedAt:Date.now()}
    return this.transact([id], ([state]) => {
      if (preserve) {
        if (state.edit) state.copies.push(state.edit)
        state.edit = value
      } else if ((state.edit?.version || '') === base || (!state.edit && state.pending.some(item=>item.version===base))) {
        // Keystrokes queued while v7 was freezing still belong in the main
        // editor if that exact freeze just vacated it.
        state.edit = value.text ? value : undefined
      }
      else {
        const index = state.copies.findIndex(d=>d.version===base)
        if (index >= 0) state.copies.splice(index,1)
        if (value.text) state.copies.push(value)
      }
    })
  }
  freeze(id: string, input: Submission) {
    if (containsDraftCredential(input.text)) return Promise.reject(new Error('private draft'))
    const value = {...input}
    return this.transact([id], ([state]) => {
      if (state.pending.some(item => item.request === value.request)) throw new Error('already submitted')
      const saved = state.edit?.version === value.version ? state.edit
        : state.copies.find(item => item.version === value.version)
      if (!saved || saved.text !== value.text || saved.skill !== value.skill) throw new Error('draft changed')
      if (saved === state.edit) delete state.edit
      else {
        const index = state.copies.findIndex(item => item.version === value.version)
        if (index < 0) throw new Error('draft changed')
        state.copies.splice(index,1)
      }
      state.pending.push({...value,savedAt:saved.savedAt})
    })
  }
  settle(id: string, request: string, status: 'accepted'|'failed', reason?: string) {
    return this.transact([id], ([state]) => {
      const item = state.pending.find(item=>item.request===request)
      if (!item) return
      state.pending = state.pending.filter(item=>item.request!==request)
      if (status === 'failed') state.copies.push({...item,reason})
    })
  }
  move(from: string, to: string) {
    if (from === to) return this.read(to)
    return this.transact([from,to], ([source,target]) => {
      const requests = new Set(target.pending.map(item=>item.request))
      if (source.pending.some(item=>requests.has(item.request))) throw new Error('request conflict')
      if (source.edit && target.edit) target.copies.push(source.edit)
      else target.edit ||= source.edit
      target.copies.push(...source.copies)
      target.pending.push(...source.pending)
    },true)
  }
  remove(id: string) { return this.transact([id],()=>{},true) }
}
export const draftStore = new DraftStore()
