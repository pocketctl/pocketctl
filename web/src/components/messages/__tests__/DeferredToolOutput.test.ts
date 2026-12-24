import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import ToolCallGroup from '../ToolCallGroup.vue'
import ToolCallCard from '../ToolCallCard.vue'

const handlers = new Set<(msg: any) => void>()
const send = vi.fn(() => true)
const connected = ref(true)
const user = ref<{id:number}|null>({id:7})
vi.mock('../../../composables/useAuth', () => ({ useAuth: () => ({user}) }))
vi.mock('../../../composables/useWebSocket', () => ({ useWebSocket: () => ({
  connected, send, onEvent: (handler: (msg: any) => void) => {
    handlers.add(handler)
    return () => handlers.delete(handler)
  },
}) }))
const output = '详情'.repeat(3000)
function message(id: string) {
  return { type:'tool_call', call_id:id, tool:'Read', status:'completed', output:null, expanded:false,
    output_ref:{first:3,last:4,count:2,bytes:18000,session_id:'s',tool:'Read',version:'a'.repeat(64)} }
}
async function deliver(request: any, overrides={}) {
  for (const handler of handlers) handler({...request,type:'tool_output_detail',version:'a'.repeat(64),output,...overrides})
  await nextTick()
}
function request() { return (send.mock.calls[send.mock.calls.length - 1] as any)[0] }
beforeEach(()=>{ connected.value=true; user.value={id:7}; send.mockClear() })
afterEach(()=>{ handlers.clear(); vi.useRealTimers() })

describe('tool output details', () => {
  test('opening the summary costs no reads, fetches only one selected output and keeps bodies out of the timeline', async()=>{
    const messages=[message('one'),message('two')]
    const wrapper=mount(ToolCallGroup,{props:{sessionId:'s',messages}})
    await wrapper.get('.tool-group-trigger').trigger('click')
    expect(send).not.toHaveBeenCalled()
    const buttons=wrapper.findAll('[data-tool-detail-toggle]')
    await buttons[0].trigger('click')
    const first=request()
    expect(first).toMatchObject({type:'get_tool_output',session_id:'s',call_id:'one',output_ref:messages[0].output_ref})
    await buttons[1].trigger('click')
    await wrapper.get('[data-detail-tab=output]').trigger('click')
    expect(send).toHaveBeenCalledTimes(2)
    await deliver(first)
    await deliver(request(),{session_id:'other'})
    await deliver(request(),{version:'wrong'})
    expect(wrapper.text()).not.toContain(output)
    await deliver(request())
    expect(wrapper.get('.tool-detail-output').text()).toBe(output)
    expect(messages[1].output).toBeNull()
    await deliver(request(),{type:'session_access_revoked'})
    expect(wrapper.text()).not.toContain(output)
    wrapper.unmount()
    expect(handlers.size).toBe(0)
  })
  test('never fetches during preview, times out, accepts only the retry and clears a stale account', async()=>{
    vi.useFakeTimers()
    const wrapper=mount(ToolCallGroup,{props:{sessionId:'',messages:[message('one')],expanded:true}})
    await wrapper.get('[data-tool-detail-toggle]').trigger('click')
    await wrapper.get('[data-detail-tab=output]').trigger('click')
    expect(send).not.toHaveBeenCalled()
    await wrapper.setProps({sessionId:'s'})
    const stale=request()
    await vi.advanceTimersByTimeAsync(10500)
    await wrapper.get('[data-output-retry]').trigger('click')
    expect(request().request_id).not.toEqual(stale.request_id)
    await deliver(stale)
    expect(wrapper.text()).not.toContain(output)
    await deliver(request())
    expect(wrapper.text()).toContain(output)
    user.value={id:8}
    await nextTick()
    expect(wrapper.text()).not.toContain(output)
    expect(send).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
  test('standalone card shows offline and server errors locally and ignores late replies after session change', async()=>{
    connected.value=false
    const row=message('one')
    const wrapper=mount(ToolCallCard,{props:{sessionId:'s',message:row},global:{stubs:{MarkdownRenderer:true,ToolIcon:true}}})
    await wrapper.setProps({message:{...row,expanded:true}})
    expect(send).not.toHaveBeenCalled()
    connected.value=true
    await wrapper.get('[data-output-retry]').trigger('click')
    await deliver(request(),{error:'unavailable',output:undefined})
    await wrapper.get('[data-output-retry]').trigger('click')
    await wrapper.setProps({sessionId:'other'})
    await deliver(request())
    expect(wrapper.find('markdown-renderer-stub').exists()).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})
