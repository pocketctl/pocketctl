import { ref, watch, type Ref } from 'vue'

export type SessionScope =
  | { type: 'personal' }
  | { type: 'team'; teamId: string }

export function sessionScopeKey(scope: SessionScope): string {
  return scope.type === 'personal' ? 'personal' : `team:${scope.teamId}`
}

export function scopedSessionStateKey(
  scope: SessionScope,
  sessionId: string,
  state: 'draft' | 'recipients' | 'filters' | 'reading-position' | 'open-session',
): string {
  return `${sessionScopeKey(scope)}:${sessionId}:${state}`
}

export interface DraftBase { id: string; version: string }
const draftStore = new Map<string, {text: string; base?: DraftBase}>()
export function clearScopedDrafts() { draftStore.clear() }
const readingPositionStore = new Map<string, number>()

export function useScopedSessionDraft(
  scope: Readonly<Ref<SessionScope>>,
  sessionId: Readonly<Ref<string>>,
  owner: Readonly<Ref<string>> = ref(''),
  field: 'draft' | 'recipients' = 'draft',
): { draft: Ref<string>; draftBase: Ref<DraftBase | undefined>; clearDraft(session?: string): void } {
  const draft = ref('')
  const draftBase = ref<DraftBase>()
  let activeKey = ''

  const key = (id: string) => JSON.stringify([owner.value, scopedSessionStateKey(scope.value, id, field)])
  watch([scope, sessionId, owner], ([, nextSessionId]) => {
    if (activeKey) {
      if (draft.value) draftStore.set(activeKey, {text:draft.value, base:draftBase.value})
      else draftStore.delete(activeKey)
    }
    activeKey = key(nextSessionId)
    const entry = draftStore.get(activeKey)
    draftBase.value = entry?.base
    draft.value = entry?.text ?? ''
  }, { immediate: true })

  watch([draft, draftBase], ([value, base]) => {
    if (!activeKey) return
    if (value) draftStore.set(activeKey, {text:value, base})
    else draftStore.delete(activeKey)
  })

  return {
    draft, draftBase,
    clearDraft(id = sessionId.value): void {
      if (key(id) === activeKey) draft.value = ''
      draftStore.delete(key(id))
    },
  }
}

export function getScopedReadingPosition(scope: SessionScope, sessionId: string): number | null {
  return readingPositionStore.get(scopedSessionStateKey(scope, sessionId, 'reading-position')) ?? null
}

export function setScopedReadingPosition(scope: SessionScope, sessionId: string, position: number): void {
  readingPositionStore.set(scopedSessionStateKey(scope, sessionId, 'reading-position'), Math.max(0, position))
}

export function clearPersonalSessionDrafts(owner: string, sessions: Set<string>) {
  const fields = new Set([...sessions].map(id => scopedSessionStateKey({type:'personal'},id,'draft')))
  for (const key of draftStore.keys()) {
    const [scope, field] = JSON.parse(key)
    if (typeof scope !== 'string' || !scope.startsWith('[')) continue
    try {
      if (JSON.parse(scope)[0] === owner && fields.has(field)) draftStore.delete(key)
    } catch { /* An unrelated owner can use an opaque key. */ }
  }
}
