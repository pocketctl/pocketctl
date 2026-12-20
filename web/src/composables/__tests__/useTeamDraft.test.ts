import { effectScope, ref } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import { clearTeamDrafts, useTeamDraft } from '../useTeamDraft'

const scope = (relay = 'r1', user = 7, team = 't1', room = 'room') =>
  JSON.stringify([relay, user, team, room])

afterEach(() => {
  vi.restoreAllMocks()
  clearTeamDrafts()
})

test('isolates drafts between rooms, teams, accounts and Relay origins even on same-tick navigation', () => {
  const effects = effectScope()
  const identity = ref(scope())
  const ready = ref(true)
  const state = effects.run(() => useTeamDraft(identity, ready))!
  state.draft.value = 'original'
  for (const next of [scope('r2'), scope('r1', 8), scope('r1', 7, 't2'), scope('r1', 7, 't1', 'room-2')]) {
    identity.value = next
    expect(state.draft.value).toBe('')
    state.draft.value = 'other'
  }
  ready.value = false
  identity.value = scope()
  expect(state.draft.value).toBe('')
  ready.value = true
  expect(state.draft.value).toBe('original')
  state.draft.value = ''
  identity.value = scope('r2')
  expect(state.draft.value).toBe('other')
  identity.value = scope()
  expect(state.draft.value).toBe('')
  effects.stop()
})

test('handles malformed stored recipients without routing text to an unintended Agent', () => {
  const effects = effectScope()
  const ready = ref(true)
  const state = effects.run(() => useTeamDraft(ref(scope()), ready))!
  state.draft.value = 'test-corrupt-draft'
  const key = Object.keys(sessionStorage).find(k => sessionStorage.getItem(k)?.includes('test-corrupt-draft'))!
  expect(key).toBeTruthy()
  for (const raw of ['{', '{"text":"hello","mentions":[null],"referenceID":null}']) {
    ready.value = false
    sessionStorage.setItem(key, raw)
    ready.value = true
    expect(state.draft.value).toBe('')
    expect(state.mentions.value).toEqual([])
  }
  effects.stop()
})

test('a failed storage write preserves in-memory edits and removes the stale persisted version', () => {
  const effects = effectScope()
  const ready = ref(true)
  const state = effects.run(() => useTeamDraft(ref(scope()), ready))!
  state.draft.value = 'stale text'
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota exceeded') })
  state.draft.value = 'new text'
  expect(Object.values(sessionStorage).join()).not.toContain('stale text')
  ready.value = false
  ready.value = true
  expect(state.draft.value).toBe('new text')
  effects.stop()
})
