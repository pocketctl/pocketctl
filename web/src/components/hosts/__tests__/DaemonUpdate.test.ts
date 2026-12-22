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
  it.each(['waiting_for_sessions', 'waiting_for_interaction', 'waiting_for_compatible_sessions', 'candidate_start_requested'])(
    'shows %s while polling the original job without submitting again', async detail => {
      get.mockResolvedValue({ok:true, data:{...available,job:{id:'pending-id',phase:'switching',detail,finished:false,target_version:'v1.0.1'}}})
      const view = mount(DaemonUpdate, {props})
      await flushPromises()
      const label = view.get('[role="status"]').text()
      expect(label).toMatch(/自动升级|恢复会话|automatically|restoring sessions/)
      await view.get('.version-row button').trigger('click')
      expect(view.text()).toContain('pending-id')
      expect(view.text().split(label)).toHaveLength(2)
      expect(view.find('.confirm-update').exists()).toBe(false)
      expect(post).not.toHaveBeenCalled()
      view.unmount()
    })
  it('shows incomplete recovery with a short identifier and a localized reason',async()=>{
    get.mockResolvedValue({ok:true,data:{...available,job:{id:'pending-id',phase:'needs_attention',detail:'restored_service_unhealthy',
      finished:false,target_version:'v1.0.1',recovery:{total:13,restored:12,pending:[{id:'abcd1234',reason:'timeout'}],server_changed:false}}}})
    const view=mount(DaemonUpdate,{props})
    await flushPromises()
    expect(view.text()).toContain('12/13')
    expect(view.text()).toContain('abcd1234')
    expect(view.text()).toMatch(/项目启动超时|project startup timed out/)
    expect(view.text()).not.toContain('restored_service_unhealthy')
    await view.get('.version-row button').trigger('click')
    expect(view.text()).toContain('pending-id')
    expect(post).not.toHaveBeenCalled()
    view.unmount()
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
