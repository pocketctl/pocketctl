import {mount} from '@vue/test-utils'
import {h,nextTick,ref} from 'vue'
import {expect, test, vi} from 'vitest'
import SessionProgress from '../SessionProgress.vue'
import {useLocale} from '../../composables/useLocale'
import {type Decision,type WorkSummary,useWorkProgress} from '../../composables/useWorkProgress'
import type {ReturnView} from '../../composables/useSessionContinuity'
import {organizationRequest} from '../../services/sessionOrganization'
vi.mock('../../services/sessionOrganization',()=>({organizationRequest:vi.fn()}))

test('live updates change truncation without inventing historical gaps or hiding real ones',async()=>{
  const view=ref<ReturnView>({ref:'v',row:'17',through:'155',latest:'155',session_id:'a',basis:'away',
    daemon_id:'H',from:'11',left:null,returned:'2025-01-01T10:45:00Z',team:false,read:null,messages:[]})
  const pending=Array.from({length:32},(_,i)=>({id:String(i),request_id:'Q'+i,kind:'question',state:'open',title:'Original',revision:'1',item_id:'q'+i}))
  const initial={...view.value,pending,partial:true,history_partial:false,pending_truncated:true,newer:false,entries:[]}
  const api=vi.mocked(organizationRequest)
  let progress!:ReturnType<typeof useWorkProgress>
  const wrapper=mount({setup(){
    progress=useWorkProgress(view,()=>true,()=>{})
    return ()=>h('div')
  }})
  try {
    api.mockResolvedValueOnce(initial)
    await progress.load()
    expect(progress.data.value?.pending_truncated).toBe(true)
    // Discovery metadata advances the cursor but not the frozen work facts.
    view.value.latest='157'
    api.mockResolvedValueOnce({ref:'v',pending_truncated:false,pending,newer:false})
    await progress.load()
    expect(progress.data.value?.newer).toBe(false)
    api.mockResolvedValueOnce({ref:'v',pending_truncated:false,pending,newer:true})
    await progress.load()
    expect(api.mock.calls[api.mock.calls.length-1]?.[0]).toContain('live=1')
    expect(progress.data.value?.pending_truncated).toBe(false)
    api.mockResolvedValueOnce({ref:'v',pending_truncated:false,pending:[],newer:true})
    await progress.load()
    expect(progress.data.value).toBeUndefined()
    api.mockResolvedValueOnce({...initial,history_partial:true})
    await progress.load(true)
    api.mockResolvedValueOnce({ref:'v',pending_truncated:false,pending:[],newer:false})
    await progress.load()
    expect(progress.data.value?.history_partial).toBe(true)
  } finally {wrapper.unmount()}
})

test('V62104 counts only hidden requests when status and language change',async()=>{
  const item=(id:string,state:string):Decision=>({id,request_id:id,kind:'approval',state,title:'原始请求 '+id,revision:'1',item_id:id})
  const data:WorkSummary={ref:'v',row:'17',through:'155',session_id:'a',basis:'away',newer:false,
    partial:false,round:false,left:'2025-01-01T10:18:00Z',returned:'2025-01-01T10:45:00Z',pending:[],entries:[]}
  const lang=useLocale()
  const original=lang.locale.value
  lang.setLocale('en')
  const w=mount(SessionProgress,{props:{data,frozen:'155',hasAnchor:true,hasUnread:true,live:true}})
  const more=()=>w.find('.brief-pending .link')
  const rows=[item('A7','open'),item('Q7','submitting'),item('Q8','snoozed')]
  try {
    expect(w.text()).toContain('27 min')
    for(let n=0;n<=3;n++){
      await w.setProps({data:{...data,pending:rows.slice(0,n)}})
      if(n<2) expect(more().exists()).toBe(false)
      else expect(more().text()).toBe((n-1)+' more')
    }
    await more().trigger('click')
    expect(w.findAll('[data-request]')).toHaveLength(3)
    lang.setLocale('zh');await nextTick()
    expect(w.text()).toContain('27 分钟')
    expect(w.text()).toContain('原始请求 Q8')
    await more().trigger('click')
    expect(more().text()).toBe('另 2 项')
    await w.setProps({data:{...data,pending:rows.slice(1)}})
    expect(more().text()).toBe('另 1 项')
    expect(w.text()).not.toContain('待你决定')
    const end={id:'99',kind:'turnDone',at:data.returned}
    await w.setProps({data:{...data,pending:rows.slice(0,1),entries:[end]}})
    expect(w.find('[data-fact=turnDone]').exists()).toBe(false)
    await w.setProps({data:{...data,entries:[end]}})
    expect(w.find('[data-fact=turnDone]').exists()).toBe(true)
    await w.setProps({data:{...data,pending:rows.slice(1)}})
    await w.setProps({live:false})
    expect(more().exists()).toBe(false)
    expect(w.findAll('[data-request]')).toHaveLength(0)
  } finally { w.unmount();lang.setLocale(original) }
})

test('P1-05 capped request groups are not exact totals, including folded and live views',async()=>{
  const pending=Array.from({length:32},(_,i)=>({id:String(i),request_id:'Q'+i,kind:'question',state:'open',title:'Original',revision:'1',item_id:'q'+i}))
  const data={ref:'v',row:'17',through:'155',session_id:'a',basis:'away',newer:false,
    partial:true,pending_truncated:true,round:false,returned:'2025-01-01T10:45:00Z',pending,entries:[]}
  const lang=useLocale(),old=lang.locale.value
  lang.setLocale('en')
  const w=mount(SessionProgress,{props:{data,frozen:'155',hasAnchor:true,hasUnread:true,live:true},global:{stubs:{teleport:true}}})
  try {
    expect(w.get('.brief-pending b').text()).toContain('Showing the first 32')
    await w.get('header button[aria-expanded]').trigger('click')
    expect(w.get('.brief').text()).toContain('Showing the first 32')
    lang.setLocale('zh');await nextTick()
    expect(w.get('.brief').text()).toContain('仅显示前 32 项')
    expect(w.get('.progress-panel section b').text()).toContain('仅显示前 32 项')
    await w.setProps({data:{...data,pending_truncated:false}})
    expect(w.get('.brief').text()).not.toContain('仅显示前')
    expect(w.get('.brief').text()).toContain('待你决定 32')
    await w.setProps({data,live:false})
    expect(w.text()).not.toContain('待你决定')
  } finally {w.unmount();lang.setLocale(old)}
})

test('P2-01 exposes plan and file counts on the signed-off progress card',()=>{
  const data={ref:'v',row:'17',through:'155',session_id:'a',basis:'away',newer:false,
    partial:false,round:false,left:'2025-01-01T10:18:00Z',returned:'2025-01-01T10:45:00Z',pending:[],
    planTotal:5,planCompleted:3,fileCount:2,editCount:4,
    entries:[{id:'1',kind:'edit',text:'src/file',at:''},{id:'2',kind:'planActive',text:'check',at:''}]}
  const w=mount(SessionProgress,{props:{data,frozen:'155',hasAnchor:true,hasUnread:true,live:true}})
  expect(w.text()).toMatch(/3\s*\/\s*5/)
  expect(w.get('[data-fact=edit]').text()).toMatch(/2.*4/)
  w.unmount()
})


test('P2-01 objective exit evidence remains visible and localized even when the reply disagrees',async()=>{
  const returned='2025-01-01T10:45:00Z'
  const data:WorkSummary={ref:'v',row:'17',through:'155',session_id:'a',basis:'away',newer:false,
    partial:false,round:false,returned,pending:[],entries:[
      {id:'1',kind:'testFailed',at:returned,text:'assertion mismatch',exit:7},
      {id:'2',kind:'reply',at:returned,text:'All tests passed'},
    ]}
  const lang=useLocale()
  const original=lang.locale.value
  const w=mount(SessionProgress,{props:{data,frozen:'155',hasAnchor:true,hasUnread:true,live:true}})
  try {
    lang.setLocale('en');await nextTick()
    expect(w.get('[data-fact=testFailed]').text()).toContain('Exit code 7')
    expect(w.get('[data-fact=reply]').text()).toContain('All tests passed')
    lang.setLocale('zh');await nextTick()
    expect(w.get('[data-fact=testFailed]').text()).toContain('退出码 7')
    expect(w.get('[data-fact=reply]').text()).toContain('All tests passed')
  } finally {w.unmount();lang.setLocale(original)}
})
