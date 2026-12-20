import { ref, watch, type Ref } from 'vue'
import type { TeamMention } from '../utils/teamMentions'

const prefix = 'pocketctl:team-draft:v1:'
// Only used when this tab cannot write sessionStorage.
const fallback = new Map<string, string>()

function save(key: string, value: string | null) {
  fallback.delete(key)
  try {
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
  } catch {
    if (value !== null) fallback.set(key, value)
    // A quota error must not leave an older draft to be restored on reload.
    try { sessionStorage.removeItem(key) } catch { /* Storage disabled. */ }
  }
}

export function clearTeamDrafts() {
  fallback.clear()
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key)
    }
  } catch { /* Storage disabled. */ }
}

interface TeamDraft {
  text: string
  mentions: TeamMention[]
  referenceID: string | null
}

function read(key: string): TeamDraft | undefined {
  try {
    const raw = fallback.get(key) ?? sessionStorage.getItem(key)
    if (!raw) return
    const saved: TeamDraft = JSON.parse(raw)
    if (typeof saved?.text === 'string' &&
        (saved.referenceID === null || typeof saved.referenceID === 'string') &&
        Array.isArray(saved.mentions) && saved.mentions.every(m =>
          typeof m?.id === 'string' && m.id && ['member', 'agent', 'question', 'all'].includes(m.kind) &&
          Number.isSafeInteger(m.start) && m.start >= 0 && typeof m.token === 'string' &&
          m.token.startsWith('@') && saved.text.startsWith(m.token, m.start))) return saved
  } catch { /* Ignore malformed or unavailable storage. */ }
}

// The scope includes Relay, user, Team and room. Only restore after the
// server has confirmed current membership, including after a hard reload.
export function useTeamDraft(scope: Readonly<Ref<string>>, authorized: Readonly<Ref<boolean>>) {
  const draft = ref('')
  const mentions = ref<TeamMention[]>([])
  const referenceID = ref<string | null>(null)
  let activeKey = ''

  function replace(saved?: TeamDraft) {
    draft.value = saved?.text ?? ''
    mentions.value = saved?.mentions ?? []
    referenceID.value = saved?.referenceID ?? null
  }

  watch([scope, authorized], ([owner, allowed]) => {
    activeKey = ''
    const key = allowed ? prefix + owner : ''
    replace(key ? read(key) : undefined)
    activeKey = key
  }, { immediate: true, flush: 'sync' })

  // Keep the routing decision with its text. Never save a copy of the
  // quoted message, which can become inaccessible between visits.
  watch([draft, mentions, referenceID], ([text, targets, id]) => {
    if (!activeKey) return
    save(activeKey, text || id ? JSON.stringify({ text, mentions: targets, referenceID: id }) : null)
  }, { flush: 'sync' })

  function clearDraft() {
    replace()
    save(prefix + scope.value, null)
  }
  return { draft, mentions, referenceID, clearDraft }
}
