import { effectScope, nextTick, ref } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { draftStore, DraftStore } from '../../services/sessionDraftStore'
import { usePersonalDraft } from '../usePersonalDraft'

afterEach(()=>vi.restoreAllMocks())
async function editor(id:string) {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  const db = new DraftStore(async()=>({key,valid:()=>true}))
  vi.spyOn(draftStore,'read').mockImplementation(db.read.bind(db))
  vi.spyOn(draftStore,'edit').mockImplementation(db.edit.bind(db))
  vi.spyOn(draftStore,'freeze').mockImplementation(db.freeze.bind(db))
  vi.spyOn(draftStore,'settle').mockImplementation(db.settle.bind(db))
  const scope=effectScope(), session=ref(id), text=ref(''), composing=ref(false)
  const state = scope.run(()=>usePersonalDraft(session,text,()=>undefined,composing))!
  return {db,scope,session,text,composing,state}
}
test('D02 same text entered during freeze remains the active edit after a late receipt',async()=>{
  const {scope,db,text,state}=await editor('editor')
  try {
    text.value='same'
    const dispatch=vi.fn(()=>true)
    const send=state.submit({kind:'input',request:'r1'},dispatch)
    text.value='other'
    text.value='same'
    await send
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(text.value).toBe('same')
    state.settle('r1','accepted')
    await vi.waitFor(async()=>{
      const stored=await db.read('editor')
      expect(stored.edit?.text).toBe('same')
      expect(stored.pending).toHaveLength(0)
    },{timeout:10000})
  } finally {scope.stop()}
})
test('D01/04 never persist composing text or dispatch a frozen draft into another scope',async()=>{
  const {scope,session,text,composing,state}=await editor('ime')
  try {
    composing.value=true
    text.value='pin'
    expect(draftStore.edit).not.toHaveBeenCalled()
    text.value='拼'
    composing.value=false
    const dispatch=vi.fn(()=>true)
    const send=state.submit({kind:'input',request:'r2'},dispatch)
    session.value='different'
    text.value=''
    await nextTick()
    await send
    expect(dispatch).not.toHaveBeenCalled()
    expect(state.pending.value).toHaveLength(0)
  } finally {scope.stop()}
})

test('D01 explicit credentials never replace a saved ordinary draft, including on one-time unsaved send',async()=>{
  const {scope,db,text,state}=await editor('private-input')
  try {
    const safe='请说明 password 和 API key 的差异'
    text.value=safe
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'),{timeout:10000})
    for (const value of ['password=test','api_key: example','Authorization: Bearer example','-----BEGIN RSA PRIVATE KEY-----','AKIA0000000000000000']) {
      text.value=value
      expect(state.saved.value).toBe('sensitive')
    }
    const dispatch=vi.fn(()=>true)
    await state.submit({kind:'input',request:'r3'},dispatch)
    expect(dispatch).not.toHaveBeenCalled()
    await state.submit({kind:'input',request:'r3'},dispatch,true)
    expect(dispatch).toHaveBeenCalledTimes(1)
    const record=await db.read('private-input')
    expect(record.edit?.text).toBe(safe)
    expect(record.copies).toHaveLength(0)
    expect(record.pending).toHaveLength(0)
  } finally { scope.stop() }
})

test('D02 temporary loss of the same writer scope preserves the draft base across a turn', async () => {
  const {scope,session,text,state,db}=await editor('turn-resume')
  try {
    text.value='phone'
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    session.value=''
    await nextTick()
    session.value='turn-resume'
    await nextTick()
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    text.value='independent next turn'
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    const stored=await db.read('turn-resume')
    expect(stored.edit?.text).toBe('independent next turn')
    expect(stored.copies).toHaveLength(0)
  } finally { scope.stop() }
})

test('D02 another tab winning during suspension keeps its edit and the resumed copy', async () => {
  const {scope,session,text,state,db}=await editor('turn-concurrent')
  try {
    text.value='first phone'
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    const base=(await db.read('turn-concurrent')).edit!.version
    session.value=''
    await nextTick()
    await db.edit('turn-concurrent',base,{version:'other',text:'second tab'})
    session.value='turn-concurrent'
    await nextTick()
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    text.value='first phone continued'
    await vi.waitFor(()=>expect(state.saved.value).toBe('saved'))
    const stored=await db.read('turn-concurrent')
    expect(stored.edit?.text).toBe('second tab')
    expect(stored.copies.map(x=>x.text)).toEqual(['first phone continued'])
  } finally { scope.stop() }
})

test('D02 returning via inbox retains the persisted edit base on remount', async () => {
  const {useScopedSessionDraft} = await import('../useScopedSessionState')
  const id = 'via-inbox'
  const {db,scope}=await editor('storage')
  scope.stop()
  function mount() {
    const component=effectScope()
    const editor=component.run(()=>{
      const {draft,draftBase}=useScopedSessionDraft(ref({type:'personal'} as const),ref(id),ref('owner'))
      const state=usePersonalDraft(ref(id),draft,()=>undefined,ref(false),draftBase)
      return {draft,state}
    })!
    return {...editor,dispose:()=>component.stop()}
  }
  const original=mount()
  original.draft.value='phone'
  await vi.waitFor(()=>expect(original.state.saved.value).toBe('saved'))
  original.dispose()
  const returned=mount()
  try {
    expect(returned.draft.value).toBe('phone')
    await vi.waitFor(()=>expect(returned.state.saved.value).toBe('saved'))
    returned.draft.value='independent'
    await vi.waitFor(()=>expect(returned.state.saved.value).toBe('saved'))
    const stored=await db.read(id)
    expect(stored.edit?.text).toBe('independent')
    expect(stored.copies).toHaveLength(0)
  } finally {returned.dispose()}
})
