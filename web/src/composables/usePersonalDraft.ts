import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { draftStore, type Drafts, type Edit, type Submission } from '../services/sessionDraftStore'
import { containsDraftCredential } from '../utils/sensitiveDraft'
import { createClientId } from '../utils/clientId'

import type { DraftBase } from './useScopedSessionState'

export function usePersonalDraft(scope: Ref<string>, text: Ref<string>, selectedSkill: () => string | undefined, composing: Ref<boolean>, draftBase: Ref<DraftBase | undefined> = ref<DraftBase>()) {
  const saved = ref(''), busy = ref(false), version = ref(''), copies = ref<Edit[]>([]), pending = ref<Submission[]>([])
  const requiredSkill = ref('')
  // Independent of IDB availability and never inferred by comparing text.
  const revision = ref(0)
  const alternatives = computed(() => copies.value.filter(item => item.version !== version.value))
  let activeId = ''
  let internal = false, generation = 0, writes = Promise.resolve()
  const assign = (value: string) => {
    internal = true
    try { text.value = value } finally { internal = false }
  }
  function apply(state: Drafts) {
    copies.value = state.copies
    pending.value = state.pending
    if (version.value && state.edit && state.edit.version !== version.value) copies.value.push(state.edit)
  }
  function enqueue(write: () => Promise<void>) {
    const current = generation
    writes = writes.then(async () => {
      if (current !== generation) return
      try { await write() } catch { if (current === generation) saved.value = 'local' }
    })
  }
  function save(value: string, preserve = false) {
    const id = scope.value
    if (!id || activeId !== id || internal || composing.value) return
    if (containsDraftCredential(value)) {
      saved.value = 'sensitive'
      return
    }
    const base = version.value, current = generation, editRevision = revision.value
    const draft = {version:createClientId(), text:value, skill:(selectedSkill() || requiredSkill.value) || undefined}
    version.value = value ? draft.version : ''
    draftBase.value = value ? { id, version: draft.version } : undefined
    saved.value = 'saving'
    enqueue(async () => {
      const state = await draftStore.edit(id,base,draft,preserve)
      if (current !== generation) return
      if (revision.value === editRevision && version.value === (value ? draft.version : '')) {
        apply(state)
        saved.value = value ? 'saved' : ''
      }
    })
  }
  function reloadDraft() {
    const id = scope.value, current = generation
    if (!id) return
    enqueue(async () => {
      const state = await draftStore.read(id)
      if (current !== generation || scope.value !== id) return
      apply(state)
      if (!version.value && !text.value && state.edit) {
        version.value = state.edit.version
        draftBase.value = { id, version: state.edit.version }
        requiredSkill.value = state.edit.skill || ''
        assign(state.edit.text)
        saved.value = 'saved'
      }
    })
  }
  // In-memory text survives an inbox round trip. Preserve its exact base,
  // never infer ownership from equal text or adopt another tab's latest edit.
  watch(scope, id => {
    const resumeBase = draftBase.value?.id === id ? draftBase.value.version : ''
    activeId = id
    generation++
    saved.value = version.value = requiredSkill.value = ''
    busy.value = false
    copies.value = []
    pending.value = []
    if (!id) return
    reloadDraft()
    if (text.value) {
      version.value = resumeBase
      save(text.value)
    }
  },{immediate:true})
  function replaceDraft(copy: Pick<Edit,'text'|'skill'>) {
    assign(copy.text)
    save(copy.text,true)
  }
  watch(composing, active => { if (!active) save(text.value) },{flush:'sync'})
  watch(text, value => {
    revision.value++
    if (!internal && !value) requiredSkill.value = ''
    save(value)
  },{flush:'sync'})
  watch(requiredSkill, () => {
    if (!internal && text.value && activeId === scope.value && !composing.value && !busy.value) save(text.value)
  })
  function settle(request: string, status: 'accepted'|'failed', reason?: string) {
    const id = scope.value, current = generation
    if (!id || !pending.value.some(item=>item.request===request)) return
    enqueue(async () => {
      const state = await draftStore.settle(id,request,status,reason)
      if (current === generation) apply(state)
    })
  }
  async function submit(data: Pick<Submission,'request'|'kind'|'turn'|'item'>, dispatch: () => boolean, skip = false) {
    const id = scope.value, current = generation
    if (busy.value || !id || activeId !== id || !text.value || composing.value) return
    if (containsDraftCredential(text.value) && !skip) return
    const frozenRevision = revision.value
    const submission = {...data,version:version.value,text:text.value,skill:(selectedSkill() || requiredSkill.value) || undefined}
    busy.value = true
    try {
      if (!skip) {
        let frozen: Drafts | undefined
        enqueue(async () => {
          const state = await draftStore.freeze(id,submission)
          if (generation !== current || id !== scope.value) {
            await draftStore.settle(id,data.request,'failed','not_written')
            return
          }
          frozen = state
        })
        await writes
        if (!frozen || current !== generation) return
        apply(frozen)
      }
      if (scope.value !== id || !dispatch()) {
        settle(data.request,'failed')
        if (revision.value === frozenRevision && version.value === submission.version) save(text.value)
        return
      }
      if (revision.value === frozenRevision && version.value === submission.version) {
        if (skip && !containsDraftCredential(submission.text)) save('')
        draftBase.value = undefined
        assign('')
        requiredSkill.value = version.value = ''
        if (!skip || containsDraftCredential(submission.text)) saved.value = ''
      }
    } catch { if (current === generation) saved.value = 'local' }
    finally { if (current === generation) busy.value = false }
  }
  onScopeDispose(() => { generation++ })
  return {saved,busy,alternatives,pending,settle,submit,requiredSkill,replaceDraft,reloadDraft,revision}
}
