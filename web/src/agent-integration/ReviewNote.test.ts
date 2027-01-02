// @vitest-environment happy-dom
import { expect,test,vi } from 'vitest'
import { mount,flushPromises } from '@vue/test-utils'
import ReviewNote from './ReviewNote.vue'

const note={reviewer:'Codex',text:'<script>review</script>',event_id:'9007199254740993',native_event_id:'native',
  version:'v',turn_id:'turn',target:{row:'9',session_id:'target',daemon_id:'host'}}
const reply={state:'human_review' as const,source_row:'1',request_id:'r',note}
const props={scopeKey:'u',request:'r',row:'1',locale:'zh' as const}
test('source navigation carries no text and only explicit acknowledgement submits an event',async()=>{
  const lookup=vi.fn(async (_request:string,body:{row:string;event_id?:string})=>
    body.event_id ? {...reply,state:'confirmed' as const} : reply)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  expect(ui.find('script').exists()).toBe(false)
  expect(ui.get('blockquote').text()).toBe(note.text)
  await ui.findAll('button')[1].trigger('click')
  const {text:_,...origin}=note
  expect(ui.emitted('origin')).toEqual([[origin]])
  expect(lookup.mock.calls).toEqual([['r',{row:'1'}]])
  const confirm=ui.findAll('button')[2]
  await Promise.all([confirm.trigger('click'),confirm.trigger('click')])
  await flushPromises()
  expect(lookup.mock.calls.slice(1)).toEqual([['r',{row:'1',event_id:note.event_id}]])
  expect(ui.text()).toContain('已确认已读，不代表采纳')
  await ui.setProps({locale:'en'})
  expect(ui.text()).toContain('Acknowledged')
  expect(ui.findAll('button')).toHaveLength(2)
})
test('discard late responses and clear stale feedback on revoked access or lost acknowledgement',async()=>{
  let finish!:(v:typeof reply)=>void
  const pending=new Promise<typeof reply>(resolve=>{finish=resolve})
  const lookup=vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(null)
    .mockResolvedValueOnce(reply).mockRejectedValueOnce(Error('lost')).mockResolvedValueOnce({...reply,source_row:'2'})
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await ui.setProps({scopeKey:'u2'})
  finish(reply)
  await flushPromises()
  expect(ui.text()).toContain('暂时无法核实')
  expect(ui.text()).not.toContain(note.text)
  await ui.get('button').trigger('click')
  await flushPromises()
  await ui.findAll('button')[2].trigger('click')
  await flushPromises()
  expect(ui.text()).toContain('待核对')
  expect(ui.text()).not.toContain(note.text)
  await ui.get('button').trigger('click')
  await flushPromises()
  expect(lookup.mock.calls.slice(-1)[0]).toEqual(['r',{row:'1'}])
  expect(ui.text()).toContain('已读结果待核对')
})

test('empty scope revokes immediately even while acknowledgement is pending',async()=>{
  let finish!:(v:unknown)=>void
  const pending=new Promise(resolve=>{finish=resolve})
  const lookup=vi.fn().mockResolvedValueOnce(reply).mockReturnValueOnce(pending)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  await ui.findAll('button')[2].trigger('click')
  await ui.setProps({scopeKey:''})
  finish({...reply,state:'confirmed'})
  await flushPromises()
  expect(ui.text()).toContain('无法核实访问权限')
  expect(ui.text()).not.toContain(note.text)
  expect(ui.get('button').element.disabled).toBe(true)
  expect(lookup).toHaveBeenCalledTimes(2)
})
test('refresh only the original request while evidence arrives, reject a changed version on confirmation',async()=>{
  const lookup=vi.fn().mockResolvedValueOnce({...reply,state:'waiting'})
    .mockResolvedValueOnce({...reply,state:'result_unknown'}).mockResolvedValueOnce(reply)
    .mockResolvedValueOnce({...reply,state:'confirmed',note:{...note,version:'v2'}})
  const ui=mount(ReviewNote,{props:{...props,locale:'en',lookup}})
  await flushPromises()
  for (const label of ['Waiting for feedback','Outcome unknown']) {
    expect(ui.text()).toContain(label)
    expect(ui.find('blockquote').exists()).toBe(false)
    await ui.get('button').trigger('click')
    await flushPromises()
  }
  expect(lookup.mock.calls.every(([request,body])=>request==='r' && !body.event_id)).toBe(true)
  await ui.findAll('button')[2].trigger('click')
  await flushPromises()
  expect(ui.text()).toContain('Acknowledgement unknown')
  expect(ui.find('blockquote').exists()).toBe(false)
})

test('version and platform evidence stay distinct from tool success and the opinion',async()=>{
  const repo={repository_id:'api',branch:'main',expected_branch:'main',commit_sha:'a'.repeat(40),
    reviewed_sha:'b'.repeat(64),worktree:'clean',status:'failed',
    check:{tool_result:'passed',pipeline_id:'p1',report_id:'rp1',check_id:'unit',checked_at:'2026-12-30T02:00:00Z'}}
  const workspace={basis:'stale',requirement_ref:'R4-local',workspace_id:'two-repos',environment:'local',
    repositories:[repo,{...repo,repository_id:'web',status:'missing',check:undefined}]}
  const lookup=vi.fn().mockResolvedValueOnce({...reply,note:{...note,workspace}})
    .mockResolvedValueOnce({...reply,note:{...note,workspace:{...workspace,basis:'current'}}}).mockResolvedValueOnce(reply)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  expect(ui.text()).toContain('历史参考')
  expect(ui.text()).toContain(repo.reviewed_sha)
  expect(ui.text()).toContain(repo.commit_sha)
  expect(ui.text()).toContain('平台检查失败')
  expect(ui.text()).toContain('缺少检查证据')
  await ui.findAll('button')[1].trigger('click')
  expect(ui.emitted('origin')![0][0]).not.toHaveProperty('workspace')
  await ui.setProps({locale:'en'})
  await ui.get('button').trigger('click')
  await flushPromises()
  expect(ui.text()).toContain('Code inspection is unverified')
  expect(ui.text()).toContain('Tool · passed')
  expect(ui.text()).toContain('Platform check failed')
  await ui.setProps({scopeKey:'next'})
  await flushPromises()
  expect(ui.text()).toContain('No version binding')
  expect(ui.find('details').exists()).toBe(false)
})

test('both host receipts, limited scan and account switch without leaking private fields',async()=>{
  const repositories=['api','web'].map((repository_id,i)=>({repository_id,branch:'main',expected_branch:'main',
    reviewed_branch:'topic',reviewed_sha:'b'.repeat(40),commit_sha:'a'.repeat(40),worktree:'clean',
    reviewed_worktree:'clean',status:'missing',check:{tool_result:i?'failed':'passed',
    relay_event_id:i?'701':'700',directory:'/private/example',action_id:'not-for-display'}}))
  const workspace={basis:'stale',truncated:true,repositories}
  const lookup=vi.fn().mockResolvedValueOnce({...reply,note:{...note,workspace}}).mockResolvedValueOnce(null)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  expect(ui.text()).toContain('部分历史')
  const items=ui.findAll('article')
  expect(items).toHaveLength(2)
  expect(items[0].text()).toContain('passed')
  expect(items[1].text()).toContain('failed')
  expect(items[1].text()).toContain('#701')
  expect(ui.html()).not.toMatch(/private|not-for-display/)
  await ui.setProps({locale:'en'})
  expect(ui.text()).toContain('History scan limited')
  await ui.setProps({scopeKey:'other-account'})
  await flushPromises()
  expect(ui.find('article').exists()).toBe(false)
  expect(ui.text()).not.toContain(note.text)
  expect(lookup.mock.calls.every(([,input])=>!input.event_id)).toBe(true)
})

test('file review is scoped to the received version and a fresh request after repairs',async()=>{
  const files={status:'current',receipt:'native_echo',reviewed_version:'a'.repeat(64),current_version:'a'.repeat(64),
    reviewed_head:'b'.repeat(40),current_head:'b'.repeat(40),reason:null,
    files:[{path:'src/demo.ts',op:'add',changed:false}]}
  const historical={...files,status:'stale',reason:'content',current_version:'c'.repeat(64),
    files:[{path:'src/demo.ts',op:'add',changed:true}]}
  const lookup=vi.fn().mockResolvedValueOnce({...reply,note:{...note,files}})
    .mockResolvedValueOnce({...reply,note:{...note,files:historical}})
    .mockResolvedValueOnce({...reply,request_id:'new',note:{...note,files,event_id:'21',version:'fresh'}})
    .mockResolvedValueOnce(null)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  expect(ui.text()).toContain('原生回显')
  expect(ui.text()).toContain('已读不代表采纳')
  expect(ui.text()).not.toContain('仅复核所选材料')
  expect(ui.text()).toContain('新增')
  await ui.findAll('button')[1].trigger('click')
  expect(ui.emitted('origin')![0][0]).not.toHaveProperty('files')
  await ui.get('button').trigger('click')
  await flushPromises()
  expect(ui.text()).toContain('仅供历史参考')
  expect(ui.text()).toContain(historical.current_version)
  expect(ui.text()).toContain(files.reviewed_version)
  await ui.setProps({locale:'en'})
  expect(ui.text()).toContain('Historical feedback only')
  expect(ui.text()).toContain('Changed or out of scope')
  await ui.setProps({request:'new'})
  await flushPromises()
  expect(ui.text()).toContain('matches the review')
  expect(ui.text()).not.toContain(historical.current_version)
  await ui.setProps({scopeKey:'new-account'})
  await flushPromises()
  expect(ui.text()).not.toContain('demo.ts')
  expect(ui.text()).not.toContain(note.text)
  expect(lookup.mock.calls.every(([,body])=>!body.event_id)).toBe(true)
})

test('missing delivery or unavailable files allow refresh without acknowledgement',async()=>{
  for (const reason of ['receipt','unavailable']) {
    const files={status:'unknown',reason,receipt:reason==='receipt'?'missing':'native_echo',
      files:[{path:'old.ts',op:'delete',changed:null}]}
    const lookup=vi.fn().mockResolvedValue({...reply,note:{...note,files}})
    const ui=mount(ReviewNote,{props:{...props,lookup}})
    await flushPromises()
    expect(ui.get('[role=status]').text()).toContain('待核对')
    expect(ui.text()).not.toContain('确认已读')
    expect(ui.findAll('button')).toHaveLength(2)
    await ui.setProps({scopeKey:''})
    expect(ui.find('article').exists()).toBe(false)
  }
})

test.each(['zh','en'] as const)('initial unavailable and lost acknowledgement refresh only the original row (%s)',async locale=>{
  const lookup=vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(reply)
    .mockResolvedValueOnce(null).mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({...reply,state:'confirmed'})
  const ui=mount(ReviewNote,{props:{...props,locale,lookup}})
  await flushPromises()
  expect(ui.get('[role=status]').text()).toContain(locale==='zh'?'暂时无法核实':'Cannot verify')
  await ui.get('button').trigger('click')
  await flushPromises()
  const ack=ui.findAll('button')[2]
  await Promise.all([ack.trigger('click'),ack.trigger('click')])
  await flushPromises()
  for(let i=0;i<2;i++){
    expect(ui.find('blockquote').exists()).toBe(false)
    expect(ui.get('[role=status]').text()).toContain(locale==='zh'?'已读结果待核对':'Acknowledgement unknown')
    expect(ui.findAll('button')).toHaveLength(1)
    await ui.get('button').trigger('click')
    await flushPromises()
  }
  expect(lookup.mock.calls).toEqual([['r',{row:'1'}],['r',{row:'1'}],['r',{row:'1',event_id:note.event_id}],['r',{row:'1'}],['r',{row:'1'}]])
  expect(ui.get('[role=status]').text()).toContain(locale==='zh'?'不代表采纳':'not adoption')
  ui.unmount()
})

test('changing account, request and row together never probes the next account with old identifiers',async()=>{
  const lookup=vi.fn().mockResolvedValue(reply)
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  await ui.setProps({scopeKey:'second',request:'next',row:'2'})
  await flushPromises()
  expect(lookup.mock.calls).toEqual([['r',{row:'1'}],['next',{row:'2'}]])
  expect(ui.text()).not.toContain(note.text)
  ui.unmount()
})

test('a changed native turn on acknowledgement cannot replace the displayed feedback',async()=>{
  const lookup=vi.fn().mockResolvedValueOnce(reply).mockResolvedValueOnce({...reply,state:'confirmed',note:{...note,turn_id:'other'}})
  const ui=mount(ReviewNote,{props:{...props,lookup}})
  await flushPromises()
  await ui.findAll('button')[2].trigger('click')
  await flushPromises()
  expect(ui.find('blockquote').exists()).toBe(false)
  ui.unmount()
})
