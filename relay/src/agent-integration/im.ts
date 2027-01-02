import { randomUUID } from 'node:crypto'
import type { AttentionItemRecord, AttentionItemState } from '../attention-inbox/types.js'

export type Scope = { userId: number; daemonId: string; sessionId: string; row: string }
export function scopeKey(s: Scope) {
  return JSON.stringify([s.userId, s.daemonId, s.sessionId, s.row])
}

export type Target = Scope & {
  turn_id: string
  event_id: string
  request_id: string
  itemId: string
  revision: number
  state: AttentionItemState | 'completed' | 'failed'
  expiresAt: number | null
}

// Only the authoritative projection loader supplies these fields. Never copy context or body.
export function inboxTarget(item: AttentionItemRecord, row: string, turn_id: string, event_id: string): Target | null {
  if (item.teamPrivate) return null
  const { userId, daemonId, sessionId, requestId, itemId, revision, state } = item
  return { userId, daemonId, sessionId, request_id: requestId, itemId, revision, state,
    row, turn_id, event_id, expiresAt: item.expiresAt?.getTime() ?? null }
}

export type Notice = { recipient: string; kind: 'waiting' | 'completed' | 'failed' | 'check'; href: string }
export type Receipt = 'delivered' | 'failed' | 'result_unknown'
export type Identity = { tenant: string; openId: string }
type Ports = {
  tenant: string
  now(): number
  // Server-side, single-use authorization code exchange. Never accept a recipient from the client.
  exchange(code: string, state: string): Identity | null
  enabled(userId: number): boolean
  // Return a stable grant generation only for currently readable personal sessions.
  grant(scope: Scope): string | null
  latest(scope: Scope, itemId: string): Target | null
  receive(message: Notice): Promise<Receipt>
}
type Subscription = { recipient: string; grant: string }
type Link = { target: Target; sub: Subscription; until: number }

function identity(t: Target) {
  return JSON.stringify([scopeKey(t), t.turn_id, t.event_id, t.request_id, t.itemId, t.revision])
}

export class PersonalIM {
  private states = new Map<string, { user: number; until: number }>()
  private bindings = new Map<number, string>()
  private subscriptions = new Map<string, Subscription>()
  private links = new Map<string, Link>()
  private receipts = new Map<string, Receipt | 'submitting'>()

  constructor(private ports: Ports) {}

  begin(user: number) {
    if (!Number.isSafeInteger(user) || user <= 0 || !this.ports.enabled(user) || this.bindings.has(user)) return null
    const state = randomUUID()
    this.states.set(state, { user, until: this.ports.now() + 300_000 })
    return state
  }

  bind(user: number, state: string, code: string) {
    const pending = this.states.get(state)
    if (!pending || pending.user !== user || !this.ports.enabled(user)) return false
    this.states.delete(state)
    if (pending.until <= this.ports.now() || this.bindings.has(user)) return false
    const proof = this.ports.exchange(code, state)
    if (!proof?.openId.trim() || !proof.tenant || proof.tenant !== this.ports.tenant ||
        [...this.bindings.values()].includes(proof.openId)) return false
    this.bindings.set(user, proof.openId)
    return true
  }

  unlink(user: number) {
    const recipient = this.bindings.get(user)
    this.bindings.delete(user)
    for (const [key, pending] of this.states) if (pending.user === user) this.states.delete(key)
    for (const [key, sub] of this.subscriptions) if (sub.recipient === recipient) this.subscriptions.delete(key)
  }

  subscribe(scope: Scope) {
    const recipient = this.bindings.get(scope.userId)
    if (!recipient || !this.ports.enabled(scope.userId) || !scope.row || !scope.daemonId || !scope.sessionId) return false
    const grant = this.ports.grant(scope)
    if (!grant) return false
    const key = scopeKey(scope)
    if (this.subscriptions.get(key)?.grant !== grant) this.subscriptions.set(key, { recipient, grant })
    return true
  }

  unsubscribe(scope: Scope) {
    return this.subscriptions.delete(scopeKey(scope))
  }

  private active(scope: Scope) {
    const sub = this.subscriptions.get(scopeKey(scope))
    if (!sub || !this.ports.enabled(scope.userId) || this.bindings.get(scope.userId) !== sub.recipient) return null
    if (this.ports.grant(scope) !== sub.grant) {
      this.unsubscribe(scope)
      return null
    }
    return sub
  }

  private current(t: Target) {
    const live = this.ports.latest(t, t.itemId)
    return live && identity(live) === identity(t) && live.state === t.state &&
      (live.expiresAt === null || live.expiresAt > this.ports.now()) ? live : null
  }

  async notify(t: Target) {
    const sub = this.active(t)
    if (!sub || !t.event_id || !t.turn_id || !t.itemId || !Number.isSafeInteger(t.revision) || t.revision < 1 ||
        !this.current(t)) return 'ignored'
    const kind = t.state === 'open' ? 'waiting' : t.state === 'result_unknown' ? 'check' :
      t.state === 'completed' || t.state === 'failed' ? t.state : null
    if (!kind) return 'ignored'
    const key = JSON.stringify(['feishu', this.ports.tenant, sub.recipient, identity(t)])
    const prior = this.receipts.get(key)
    if (prior) return prior
    const token = randomUUID()
    this.links.set(token, { sub, target: {...t}, until: this.ports.now() + 86_400_000 })
    this.receipts.set(key, 'submitting')
    let result: Receipt = 'result_unknown'
    try {
      result = await this.ports.receive({ recipient: sub.recipient, kind, href: '/app/im/return/' + token })
    } catch { /* Ambiguous delivery is reconciled manually. */ }
    this.receipts.set(key, result)
    return result
  }

  open(user: number | null, token: string) {
    const link = this.links.get(token)
    if (!user || !link || link.target.userId !== user || link.until <= this.ports.now() ||
        this.active(link.target) !== link.sub) return null
    const t = this.current(link.target)
    if (!t) return null
    const { daemonId, sessionId, itemId, revision, turn_id, event_id, request_id, state } = t
    return { daemonId, sessionId, itemId, revision, turn_id, event_id, request_id, state }
  }

  // Verified private sender, fixed read-only question set, no prompt or command forwarding.
  ask(sender: Identity, scope: Scope, question: string) {
    const sub = this.active(scope)
    if (!sub || sender.tenant !== this.ports.tenant || sender.openId !== sub.recipient) return null
    if (question === 'subscription') return 'subscribed'
    if (question === 'delivery') {
      const keys = [...this.links.values()].filter(l => l.sub === sub)
      const last = keys.at(-1)
      return last ? this.receipts.get(JSON.stringify(['feishu', sender.tenant, sub.recipient, identity(last.target)])) : 'none'
    }
    return null
  }
}

// Selected group excerpt stays editable in PocketCtl. No task or execution API here.
export function groupDraft(selected: string) {
  if (!selected.trim()) return null
  let text = selected
  let used = false
  return {
    edit(value: string) { text = value },
    preview() { return text },
    confirm(preview: string, confirmed: boolean) {
      if (used || confirmed !== true || !text.trim() || preview !== text) return null
      used = true
      return { description: text }
    },
  }
}
