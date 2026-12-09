import {flushPromises, mount} from '@vue/test-utils'
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {ref} from 'vue'
import DaemonUpdate from '../DaemonUpdate.vue'

const get=vi.fn(),post=vi.fn()
vi.mock('../../../composables/useAuth',()=>({useAuth:()=>({user:ref({id:4}),apiRequest:post,apiGetAuth:get})}))
const props={host:'mac',name:'Studio',online:true,version:'v1.0.0'}
const available={online:true,supported:true,current_version:'v1.0.0',latest_version:'v1.0.1',update_available:true,job:null}
describe('host daemon update',()=>{
  beforeEach(()=>{localStorage.clear();get.mockReset();post.mockReset()})
  it('pins the host and reuses the same key after a lost response and remount',async()=>{
    get.mockResolvedValue({ok:true,data:available})
    post.mockResolvedValue({ok:false,data:{}})
    for(let i=0;i<2;i++){
      const view=mount(DaemonUpdate,{props})
      await flushPromises()
      await view.get('.version-row button').trigger('click')
      expect(view.get('.confirm-update').text()).toContain('Studio')
      await view.get('.confirm-update .primary').trigger('click')
      await flushPromises()
      view.unmount()
    }
    expect(post.mock.calls).toHaveLength(2)
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1])
    expect(post.mock.calls[0][0]).toBe('/api/daemons/mac/update')
    expect(post.mock.calls[0][1].target_version).toBe('v1.0.1')
  })
  it('preserves authorization instructions from the persisted host job when disconnected',async()=>{
    get.mockResolvedValue({ok:true,data:{...available,online:false,job:{id:'a',target_version:'v1.0.1',phase:'awaiting_authorization',finished:false}}})
    const view=mount(DaemonUpdate,{props:{...props,online:false}})
    await flushPromises()
    expect(view.get('code').text()).toBe('pocketctl daemon update-transaction authorize a')
    await view.get('.version-row button').trigger('click')
    expect(view.find('[aria-expanded="true"]').exists()).toBe(true)
    expect(post).not.toHaveBeenCalled()
    view.unmount()
  })
})
