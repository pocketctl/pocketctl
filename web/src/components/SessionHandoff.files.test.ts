import { mount, flushPromises } from '@vue/test-utils'
import { expect, test, vi, afterEach } from 'vitest'
import SessionHandoff from './SessionHandoff.vue'
import type { HandoffClient, Catalog } from '../services/sessionHandoff'

const source={row:'4',daemon_id:'host',session_id:'source',revision:'src'}
const target={...source,session_id:'reader',row:'6',revision:'dst',title:'Review',agent:'codex',cwd:'/test',modes:['review' as const]}
function setup(){
  const page:Catalog & {file_review:boolean}={source,cursor:'initial',file_review:true,targets:[target],create:[],history:[],
    materials:[{section:'done',event_id:'26',reviewable:true,text:'Keep this. Remove this.'}]}
  const files=vi.fn().mockRejectedValue(Error('unavailable'))
  const client={scope:'one',available:()=>true,catalog:async()=>{await Promise.resolve();return JSON.parse(JSON.stringify(page))},reviewFiles:files,submit:vi.fn(),check:vi.fn(),open:vi.fn()} satisfies HandoffClient & {reviewFiles:typeof files}
  const wrapper=mount(SessionHandoff,{props:{client,origin:source},global:{stubs:{teleport:true}}})
  after=()=>wrapper.unmount()
  return {wrapper,client,page,files}
}
let after=()=>{}
afterEach(()=>after())
async function select(w:ReturnType<typeof setup>['wrapper']){
  await flushPromises()
  await w.findAll('fieldset input[type=checkbox]')[2].setValue(true)
  await w.get('fieldset .primary').trigger('click')
  await w.get('input[value=review]').setValue()
  await w.get('fieldset select').setValue('s6')
}
test('review in the session dialog explicitly loads authorized files and never falls back on error',async()=>{
  const {wrapper:w,files}=setup()
  await select(w)
  expect(files).not.toHaveBeenCalled()
  await w.get('[data-testid="attach-review-files"]').setValue(true)
  await flushPromises()
  expect(files).toHaveBeenCalledWith(source)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
})

const packet={snapshot:{directory:'d',head:'a'.repeat(40),version:'b'.repeat(64),files:[
  {op:'add',path:'test.txt',sha256:'c'.repeat(64),bytes:9}]},total:9,text:['<u>云</u>'],suffix:'\n\n[synthetic]\r\n'}
const attach='[data-testid="attach-review-files"]',confirm='[data-testid="confirm-review-files"]'
test('the preview is plain text, edits revoke confirmation, and the exact suffix is sent once',async()=>{
  const {wrapper:w,files,client}=setup()
  files.mockResolvedValue(packet)
  await select(w)
  await w.get(attach).setValue(true)
  await flushPromises()
  expect(w.get('pre').text()).toBe(packet.text[0])
  expect(w.find('pre u').exists()).toBe(false)
  await w.get(confirm).setValue(true)
  await w.get('textarea').setValue('  edited 🌊\n')
  expect((w.get(confirm).element as HTMLInputElement).checked).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get(confirm).setValue(true)
  const button=w.get('fieldset .primary')
  await Promise.all([button.trigger('click'),button.trigger('click')])
  expect(client.submit).toHaveBeenCalledTimes(1)
  expect(client.submit.mock.calls[0][0]).toMatchObject({content:'  edited 🌊\n'+packet.suffix,
    file_review:{version:packet.snapshot.version},target:{row:'6'},mode:'review'})
})
test('late file response after cancellation is discarded and material-only sends no file fields',async()=>{
  const {wrapper:w,files,client}=setup()
  let finish!:(x:unknown)=>void
  files.mockReturnValue(new Promise(r=>{finish=r}))
  await select(w)
  await w.get(attach).setValue(true)
  await w.get(attach).setValue(false)
  finish(packet)
  await flushPromises()
  expect(w.find('pre').exists()).toBe(false)
  await w.get('fieldset .primary').trigger('click')
  expect(client.submit.mock.calls[0][0]).not.toHaveProperty('file_review')
  expect(client.submit.mock.calls[0][0].content).not.toContain(packet.suffix)
})
test.each(['disabled','foreign','unverified'])('does not offer unauthorized files: %s',async reason=>{
  const {wrapper:w,page}=setup()
  if(reason==='disabled')page.file_review=false
  if(reason==='foreign')page.targets=[{...target,daemon_id:'other'}]
  if(reason==='unverified')page.materials[0].reviewable=false
  await select(w)
  expect(w.find(attach).exists()).toBe(false)
})
test('create is empty, reselects the new recipient, then requires fresh file confirmation',async()=>{
  const {wrapper:w,page,files,client}=setup()
  page.create=[{id:'new',agent:'codex',daemon_id:'host',cwd:'/test',modes:['review']}]
  const newTarget={...target,row:'8',session_id:'created'}
  files.mockResolvedValue(packet)
  client.submit.mockImplementationOnce(async a=>{
    const entry={...a,phase:'created',target:newTarget,refs:[]}
    page.targets.push(newTarget)
    page.history=[entry]
    return entry
  })
  await select(w)
  await w.get('fieldset select').setValue('gnew')
  await w.get(attach).setValue(true)
  expect(files).not.toHaveBeenCalled()
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  const creation=client.submit.mock.calls[0][0]
  expect(creation).not.toHaveProperty('file_review')
  expect(creation).not.toHaveProperty('content')
  expect(files).toHaveBeenCalledTimes(1)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get(confirm).setValue(true)
  await w.get('fieldset .primary').trigger('click')
  expect(client.submit.mock.calls[1][0]).toMatchObject({target:{row:'8'},create_request_id:creation.request_id})
})
test('focus clears confirmation without discarding the note; a changed file must be previewed again',async()=>{
  const {wrapper:w,client,files}=setup()
  files.mockResolvedValue(packet)
  client.submit.mockRejectedValue(Error('changed'))
  await select(w)
  await w.get('textarea').setValue('my note')
  await w.get(attach).setValue(true)
  await flushPromises()
  await w.get(confirm).setValue(true)
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(w.find(confirm).exists()).toBe(false)
  expect((w.get('fieldset select').element as HTMLSelectElement).value).toBe('')
  await w.get('fieldset select').setValue('s6')
  await w.get('[data-testid="reload-review-files"]').trigger('click')
  await flushPromises()
  await w.get(confirm).setValue(true)
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('my note')
  expect(w.find(confirm).exists()).toBe(false)
})

test('a late preview cannot follow a switch to another recipient',async()=>{
  const {wrapper:w,page,files}=setup()
  page.targets=[target,{...target,row:'7',session_id:'another'}]
  let finish!:(x:unknown)=>void
  files.mockReturnValue(new Promise(r=>{finish=r}))
  await select(w)
  await w.get(attach).setValue(true)
  await w.get('fieldset select').setValue('s7')
  finish(packet)
  await flushPromises()
  expect(w.find(confirm).exists()).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
})

test('the sending limit includes the full serialized file suffix',async()=>{
  const {wrapper:w,files}=setup()
  files.mockResolvedValue(packet)
  await select(w)
  await w.get(attach).setValue(true)
  await flushPromises()
  await w.get('textarea').setValue('文'.repeat(32000))
  expect(w.get(confirm).attributes('disabled')).toBeDefined()
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
})

const retryDone='[data-testid="recheck-done"]'
test('first answer missing evidence can be checked again without another turn or delivery',async()=>{
  const {wrapper:w,page,client}=setup()
  page.materials=[]
  await flushPromises()
  await w.findAll('fieldset input[type=checkbox]')[2].setValue(true)
  expect(w.find('fieldset select').exists()).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect(w.find(retryDone).exists()).toBe(true)
  page.materials=[{section:'done',event_id:'15',text:'First answer',reviewable:true}]
  await w.get(retryDone).trigger('click')
  await flushPromises()
  expect((w.get('select').element as HTMLSelectElement).value).toBe('15')
  await w.get('fieldset .primary').trigger('click')
  await w.get('input[value=review]').setValue()
  await w.get('fieldset select').setValue('s6')
  expect(w.find(attach).exists()).toBe(true)
  expect(client.submit).not.toHaveBeenCalled()
})
test('a manual draft cannot acquire proof when a late verified answer appears',async()=>{
  const {wrapper:w,page}=setup()
  page.materials=[]
  await flushPromises()
  await w.findAll('fieldset input[type=checkbox]')[2].setValue(true)
  await w.get('textarea').setValue('Personal note')
  page.materials=[{section:'done',event_id:'15',text:'First answer',reviewable:true}]
  await w.get(retryDone).trigger('click')
  await flushPromises()
  expect((w.get('select').element as HTMLSelectElement).value).toBe('manual')
  await w.get('fieldset .primary').trigger('click')
  await w.get('input[value=review]').setValue()
  await w.get('fieldset select').setValue('s6')
  expect(w.find(attach).exists()).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
})
test('a failed status lookup retains the original delivery ID and cannot offer a new send',async()=>{
  const {wrapper:w,page,client}=setup()
  page.history=[{request_id:'pending-original',source,target,mode:'review',operation:'deliver',refs:[],phase:'result_unknown'}]
  client.check.mockRejectedValueOnce(Error('network'))
  await flushPromises()
  await w.get('article button').trigger('click')
  await flushPromises()
  expect(w.text()).toContain('pending-original')
  expect(w.find('fieldset').exists()).toBe(false)
  page.history[0].phase='accepted'
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.find('article .primary').exists()).toBe(true)
  expect(client.check.mock.calls).toEqual([[source,'pending-original'],[source,'pending-original']])
  expect(client.submit).not.toHaveBeenCalled()
})
test('a disappearing answer after creation never downgrades the file review to plain text',async()=>{
  const {wrapper:w,page,client}=setup()
  page.create=[{id:'new',agent:'codex',daemon_id:'host',cwd:'/test',modes:['review']}]
  client.submit.mockImplementationOnce(async action=>{
    page.materials=[]
    const dest={...target,row:'8',session_id:'created'}
    page.targets.push(dest)
    page.history=[{...action,phase:'created',target:dest,refs:[]}]
    return page.history[0]
  })
  await select(w)
  await w.get('fieldset select').setValue('gnew')
  await w.get(attach).setValue(true)
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  expect(w.text()).toContain(client.submit.mock.calls[0][0].request_id)
  expect(client.submit).toHaveBeenCalledTimes(1)
})

const marker='REMOVE_432_4b814e'
const edited='Keep only ✓'
async function redacted(){
  const ctx=setup()
  const {page,wrapper:w,files}=ctx
  page.materials[0]={section:'done',event_id:'15',turn_id:'turn-1',request_id:'req-1',reviewable:true,text:edited+' '+marker}
  files.mockResolvedValue(packet)
  await select(w)
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toContain(marker)
  await w.get('textarea').setValue(edited)
  await w.get(attach).setValue(true)
  await flushPromises()
  await w.get(confirm).setValue(true)
  return ctx
}
test.each(['back','network'])('never rebuilds deleted text on %s',async path=>{
  const {wrapper:w,client}=await redacted()
  if(path==='back'){
    await w.get('fieldset button').trigger('click')
    await w.get('fieldset .primary').trigger('click')
  }else{
    vi.spyOn(client,'catalog').mockRejectedValueOnce(Error('offline'))
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    await w.get('main button').trigger('click')
    await flushPromises()
    // Old refresh returned to selection with the original event still checked.
    if(!w.find('textarea').exists())await w.get('fieldset .primary').trigger('click')
  }
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe(edited)
  expect(w.find(confirm).exists()).toBe(false)
  expect((w.get(attach).element as HTMLInputElement).checked).toBe(true)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect(client.submit).not.toHaveBeenCalled()
})

test.each(['turn','revision','body','request','proof','revoked','cursor'])('return refuses changed %s and clears the selection',async change=>{
  const {wrapper:w,page,client}=await redacted()
  if(change==='turn')page.materials[0].turn_id='other-turn'
  if(change==='revision')page.source={...source,revision:'other'}
  if(change==='body')page.materials[0].text+=' updated'
  if(change==='request')page.materials[0].request_id='other'
  if(change==='proof')page.materials[0].reviewable=false
  if(change==='revoked')page.file_review=false
  if(change==='cursor')page.cursor='newer'
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  expect(w.get('[role=alert]').text()).toMatch(/redact|删减/)
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.find('textarea').exists()).toBe(false)
  expect(w.find('select').exists()).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect(client.submit).not.toHaveBeenCalled()
})
test('late success cannot unlock a revoked page or an account switch',async()=>{
  const {wrapper:w,client,page}=await redacted()
  let resolve!:(page:Catalog)=>void
  vi.spyOn(client,'catalog').mockReturnValueOnce(new Promise(r=>{resolve=r})).mockRejectedValueOnce(Error('denied'))
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  resolve(page)
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  await w.setProps({client:{...client,scope:'other'}})
  expect(w.emitted('close')).toBeTruthy()
  expect(w.text()).not.toContain(marker)
  expect(client.submit).not.toHaveBeenCalled()
})
test('manual cancellation after return requires fresh text-only confirmation',async()=>{
  const {wrapper:w,client}=await redacted()
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  await w.get('fieldset select').setValue('s6')
  await w.get(attach).setValue(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get('[data-testid="confirm-draft"]').setValue(true)
  await w.get('fieldset .primary').trigger('click')
  expect(client.submit).toHaveBeenCalledTimes(1)
  expect(client.submit.mock.calls[0][0].content).toBe(edited)
})

test('unknown creation and lost delivery only read the two original requests',async()=>{
  const {wrapper:w,client,page}=await redacted()
  const recipient={...target,row:'9',session_id:'new-readonly'}
  page.create=[{id:'grant',cwd:recipient.cwd,daemon_id:'host',agent:'codex',modes:['review']}]
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  await w.get('fieldset select').setValue('ggrant')
  client.submit.mockImplementation(async a=>{
    page.history.unshift({operation:a.operation,source,request_id:a.request_id,mode:a.mode,
      target:a.target,phase:'result_unknown',refs:[]})
    throw Error('lost response')
  })
  client.check.mockImplementation(async(_,id)=>{
    const record=page.history.find(r=>r.request_id===id)!
    if(record.operation==='create'){
      record.target=recipient
      page.targets.push(recipient)
      record.phase='created'
    }else record.phase='accepted'
    return record
  })
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  const create=client.submit.mock.calls[0][0]
  expect(create.operation).toBe('create')
  expect(create).not.toHaveProperty('content')
  await w.get('article button').trigger('click')
  await flushPromises()
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe(edited)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get(confirm).setValue(true)
  const send=w.get('fieldset .primary')
  await Promise.all([send.trigger('click'),send.trigger('click')])
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  const delivery=client.submit.mock.calls[1][0]
  expect(delivery.request_id).not.toBe(create.request_id)
  expect(delivery).toMatchObject({operation:'deliver',content:edited+packet.suffix,create_request_id:create.request_id,
    target:{row:recipient.row},file_review:{version:packet.snapshot.version}})
  await w.get('article button').trigger('click')
  await flushPromises()
  expect(client.check.mock.calls).toEqual([[source,create.request_id],[source,delivery.request_id]])
  expect(client.submit).toHaveBeenCalledTimes(2)
})

test('switching recipient and file version keeps the edit, never the confirmation',async()=>{
  const {wrapper:w,page,files,client}=await redacted()
  page.targets.push({...target,row:'10',session_id:'another'})
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  const dest=w.get('fieldset select')
  await dest.setValue('s6')
  await w.get('[data-testid="reload-review-files"]').trigger('click')
  await flushPromises()
  await w.get(confirm).setValue(true)
  await dest.setValue('s10')
  expect(w.find(confirm).exists()).toBe(false)
  const revised={...packet,suffix:'\n[new version]',snapshot:{...packet.snapshot,version:'c'.repeat(64)}}
  files.mockResolvedValue(revised)
  await w.get('[data-testid="reload-review-files"]').trigger('click')
  await flushPromises()
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect(client.submit).not.toHaveBeenCalled()
  await w.get(confirm).setValue(true)
  await w.get('fieldset .primary').trigger('click')
  expect(client.submit.mock.calls[0][0]).toMatchObject({target:{row:'10'},content:edited+revised.suffix,
    file_review:{version:revised.snapshot.version}})
})
test('an empty edit stays empty, and a changed selection requires an explicit rebuild',async()=>{
  const {wrapper:w,client}=await redacted()
  await w.get('textarea').setValue('')
  await w.get('fieldset button').trigger('click')
  await w.get('fieldset .primary').trigger('click')
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('')
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get('fieldset button').trigger('click')
  await w.findAll('fieldset input[type=checkbox]')[0].setValue(true)
  expect(w.get('fieldset [role=alert]').text()).toMatch(/redact|删减/)
  expect(client.submit).not.toHaveBeenCalled()
})

test('no receipt after submit locks the original ID through retries without resending',async()=>{
  const {wrapper:w,client,page}=await redacted()
  client.submit.mockRejectedValue(Error('unconfirmed'))
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  const request=client.submit.mock.calls[0][0]
  expect(w.text()).toContain(request.request_id)
  expect(w.find('fieldset').exists()).toBe(false)
  window.dispatchEvent(new Event('focus'))
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.text()).toContain(request.request_id)
  page.history=[{request_id:request.request_id,operation:'deliver',source,target,mode:'review',refs:[],phase:'accepted'}]
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.find('article .primary').exists()).toBe(true)
  expect(client.submit).toHaveBeenCalledTimes(1)
  expect(client.check).not.toHaveBeenCalled()
})

test.each(['revision','cursor','materials','files','source'] as const)('m05 locked then m06 classified as %s',async reason=>{
  const {wrapper:w,page,client}=await redacted()
  vi.spyOn(client,'catalog').mockRejectedValueOnce(Error('temporary: /private/untrusted'))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(w.get('dialog').attributes('data-handoff-check')).toBe('unavailable')
  expect(w.find('fieldset').exists()).toBe(false)
  if(reason==='revision')page.source={...source,revision:'changed'}
  if(reason==='source')page.source={...source,daemon_id:'another'}
  if(reason==='cursor')page.cursor='next'
  if(reason==='materials')page.materials[0].turn_id='later'
  if(reason==='files')page.file_review=false
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.get('dialog').attributes('data-handoff-check')).toBe(reason)
  expect(w.find('fieldset').exists()).toBe(false)
  expect(w.text()).not.toContain(marker)
  expect(w.text()).not.toContain('/private')
  expect(client.submit).not.toHaveBeenCalled()
})

test('d04 same source retains edits after retry and discards recipient, preview and confirmation',async()=>{
  const {wrapper:w,client}=await redacted()
  vi.spyOn(client,'catalog').mockRejectedValueOnce(Error('temporary'))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.get('dialog').attributes('data-handoff-check')).toBe('recovered')
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe(edited)
  expect((w.get('select').element as HTMLSelectElement).value).toBe('')
  expect(w.find(confirm).exists()).toBe(false)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  await w.get('header button').trigger('click')
  expect(w.emitted('diagnostic')).toEqual([[['unavailable']],[['recovered']],[['closed']]])
  expect(w.find('textarea').exists()).toBe(false)
  expect(client.submit).not.toHaveBeenCalled()
})
test('a new generation closes the previous window without disclosing either scope',async()=>{
  const {wrapper:w,client}=await redacted()
  await w.setProps({client:{...client,scope:'sensitive-replacement'}})
  expect(w.emitted('diagnostic')).toEqual([[['generation']]])
  expect(w.emitted('close')).toHaveLength(1)
  expect(w.find('textarea').exists()).toBe(false)
})

test.each([true,false])('lost creation response after another tab delivered (linked=%s) cannot rearm the draft',async linked=>{
  const {wrapper:w,client,page,files}=await redacted()
  const recipient={...target,row:'9',session_id:'new-readonly'}
  page.create=[{id:'grant',cwd:recipient.cwd,daemon_id:'host',agent:'codex',modes:['review']}]
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  await w.get('fieldset select').setValue('ggrant')
  files.mockClear()
  client.submit.mockImplementationOnce(async a=>{
    page.cursor='newest'
    page.targets.push(recipient)
    page.history=[
      {operation:'deliver',request_id:'other-tab',source,mode:'review',phase:'accepted',target:recipient,
        ...(linked?{create_request_id:a.request_id}:{}),refs:[]},
      {operation:'create',request_id:a.request_id,source,mode:'review',phase:'created',target:recipient,refs:[]}
    ]
    throw Error('lost response')
  })
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.text()).toContain('other-tab')
  expect(w.get('dialog').attributes('data-handoff-check')).toBe('cursor')
  expect(w.findAll('[role=alert]')).toHaveLength(1)
  expect(w.find('textarea').exists()).toBe(false)
  expect(w.find('fieldset select').exists()).toBe(false)
  expect(files).not.toHaveBeenCalled()
  expect(client.submit).toHaveBeenCalledTimes(1)
})

async function remoteDraft(){
  const ctx=setup()
  const {wrapper:w,page}=ctx
  page.targets=[{...target,daemon_id:'other'}]
  await select(w)
  await w.get('textarea').setValue('Keep this.')
  await w.get('fieldset input[type=checkbox]').setValue(true)
  const confirm=w.find('[data-testid=confirm-draft]')
  if(confirm.exists())await confirm.setValue(true)
  expect(w.get('fieldset .primary').attributes('disabled')).toBeUndefined()
  return ctx
}

test('first remote review requires both confirmations, including after a text edit',async()=>{
  const {wrapper:w,client}=await remoteDraft()
  expect(w.find('[data-testid=confirm-draft]').exists()).toBe(true)
  await w.get('textarea').setValue('Keep')
  expect(w.findAll('fieldset input[type=checkbox]').map(x=>(x.element as HTMLInputElement).checked)).toEqual([false,false])
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
  expect(client.submit).not.toHaveBeenCalled()
})

test.each(['revision','target','cursor','materials'] as const)('remote preflight refuses a stale %s before writing',async change=>{
  const {wrapper:w,client,page}=await remoteDraft()
  if(change==='revision')page.source={...source,revision:'later'}
  if(change==='target')page.targets[0].revision='different'
  if(change==='cursor')page.cursor='other-tab'
  if(change==='materials')page.materials[0].text='Changed'
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(client.submit).not.toHaveBeenCalled()
  expect(w.get('dialog').attributes('data-handoff-check')).toContain(change)
  expect(w.text()).not.toContain('Remove this.')
  expect(w.find('fieldset .primary:enabled').exists()).toBe(false)
})

test('switching away while the final catalog is delayed cancels the send and clears approvals',async()=>{
  const {wrapper:w,client,page}=await remoteDraft()
  let finish!:(p:Catalog)=>void
  vi.spyOn(client,'catalog').mockReturnValueOnce(new Promise(r=>{finish=r}))
  await w.get('fieldset .primary').trigger('click')
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  finish(page)
  await flushPromises()
  expect(client.submit).not.toHaveBeenCalled()
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('Keep this.')
  expect((w.get('fieldset select').element as HTMLSelectElement).value).toBe('')
  expect(w.get('fieldset .primary').attributes('disabled')).toBeDefined()
})

test.each(['denied','changed'])('explicit remote %s keeps the request ID and removes approvals',async reason=>{
  const {wrapper:w,client}=await remoteDraft()
  client.submit.mockRejectedValue(Error(reason))
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.text()).toContain(client.submit.mock.calls[0][0].request_id)
  expect(w.find('textarea').exists()).toBe(false)
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(client.submit).toHaveBeenCalledTimes(1)
  expect(w.find('textarea').exists()).toBe(false)
})

test('offline before remote submit keeps only the edited draft and requires fresh checks',async()=>{
  const {wrapper:w,client}=await remoteDraft()
  vi.spyOn(client,'catalog').mockRejectedValueOnce(Error('offline'))
  await w.get('fieldset .primary').trigger('click')
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  await w.get('main button').trigger('click')
  await flushPromises()
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('Keep this.')
  expect((w.get('fieldset select').element as HTMLSelectElement).value).toBe('')
  await w.get('fieldset select').setValue('s6')
  expect(w.findAll('fieldset input[type=checkbox]').map(x=>(x.element as HTMLInputElement).checked)).toEqual([false,false])
  expect(client.submit).not.toHaveBeenCalled()
})

test('a lost first remote response with a newer source revision only recovers the original delivery',async()=>{
  const {wrapper:w,client,page}=await remoteDraft()
  client.submit.mockImplementationOnce(async()=>{
    page.source={...source,revision:'next'}
    throw Error('unconfirmed')
  })
  const send=w.get('fieldset .primary')
  await Promise.all([send.trigger('click'),send.trigger('click')])
  await flushPromises()
  expect(client.submit).toHaveBeenCalledTimes(1)
  const action=client.submit.mock.calls[0][0]
  expect(action).toMatchObject({operation:'deliver',mode:'review',cross_host:true,content:'Keep this.'})
  expect(w.text()).toContain(action.request_id)
  expect(w.find('fieldset').exists()).toBe(false)
  page.history=[{source,target:page.targets[0],operation:'deliver',mode:'review',refs:[],
    request_id:action.request_id,phase:'accepted',evidence:'native_echo'}]
  await w.get('main button').trigger('click')
  await flushPromises()
  expect(w.get('article').text()).toContain('native_echo')
  expect(client.submit).toHaveBeenCalledTimes(1)
  expect(w.find('textarea').exists()).toBe(false)
})

test('a new connection during remote preflight drops the old confirmations even for identical projections',async()=>{
  const {wrapper:w,client,page}=await remoteDraft()
  let finish!:(value:Catalog)=>void
  vi.spyOn(client,'catalog').mockReturnValueOnce(new Promise(resolve=>{finish=resolve}))
  await w.get('fieldset .primary').trigger('click')
  await w.setProps({client:{...client,scope:'reconnected'}})
  finish(page)
  await flushPromises()
  expect(w.emitted('close')).toHaveLength(1)
  expect(w.emitted('diagnostic')).toEqual([[['generation']]])
  expect(w.find('fieldset').exists()).toBe(false)
  expect(w.text()).not.toContain('Remove this.')
  expect(client.submit).not.toHaveBeenCalled()
})
