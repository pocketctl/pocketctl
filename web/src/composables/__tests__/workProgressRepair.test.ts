import {mount,flushPromises} from '@vue/test-utils'
import {defineComponent,h,ref} from 'vue'
import {expect,test,vi} from 'vitest'
import {useWorkProgress} from '../useWorkProgress'
import {organizationRequest} from '../../services/sessionOrganization'

vi.mock('../../services/sessionOrganization',()=>({organizationRequest:vi.fn()}))
test('P2-02 only identical simultaneous reads can share one request',async()=>{
 const api=vi.mocked(organizationRequest)
 let deliver:(value:unknown)=>void=()=>{}
 api.mockImplementation(()=>new Promise(resolve=>{deliver=resolve}))
 const view=ref<any>()
 let work!:ReturnType<typeof useWorkProgress>
 const wrapper=mount(defineComponent({setup(){
  work=useWorkProgress(view,()=>true,()=>{})
  return ()=>h('div')
 }}))
 view.value={session_id:'s',daemon_id:'h',row:'2',ref:'a',through:'9',latest:'9'}
 const initial=deliver
 void work.load()
 expect(api).toHaveBeenCalledTimes(1)
 view.value={...view.value,ref:'b'}
 expect(api).toHaveBeenCalledTimes(2)
 deliver({ref:'b',entries:[{kind:'turnDone'}],pending:[]})
 initial({ref:'a',entries:[{kind:'turnFailed'}],pending:[]})
 await flushPromises()
 expect(work.data.value?.ref).toBe('b')
 void work.load();void work.load()
 expect(api).toHaveBeenCalledTimes(3)
 void work.load(true)
 expect(api).toHaveBeenCalledTimes(4)
 wrapper.unmount()
})
