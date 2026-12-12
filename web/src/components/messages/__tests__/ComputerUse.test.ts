import { mount } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import McpElicitationCard from '../McpElicitationCard.vue'
import ComputerUseStatus from '../ComputerUseStatus.vue'
import { computerUseSummary, mergeMcpResolution, toolOutcome } from '../../../utils/computerUse'

const request = {type:'mcp_elicitation_request', mcpServer:'cua_repl', status:'pending',
  elicitationMode:'form', elicitationSchema:{type:'object',properties:{}}, elicitationSession:true}
const observation = (computerUse: string) => ({type:'tool_call',tool:'cua_repl/js',computerUse})
const host = observation('browser_host_unavailable')
describe('Computer Use', () => {
  test('a later approval card cannot hide the result of its earlier tool row', () => {
    const grant = {...request, status:'resolved', action:'accept', sessionGranted:true}
    const report = computerUseSummary([host, observation('desktop_ok'), grant])
    expect(report.last).toBe('desktop_ok')
    expect(report.canContinue).toBe(true)
    expect(computerUseSummary([host, observation('tool_failed'), grant]).canContinue).toBe(false)
  })
  test('private duplicate receipts preserve a shared refusal in both orders', () => {
    const refusal = {action:'decline', sessionGranted:false, redacted:false}
    const duplicate = {reason:'resolved_elsewhere'}
    for (const decision of [mergeMcpResolution(refusal, duplicate), mergeMcpResolution(duplicate, refusal)]) {
      expect(decision).toMatchObject({...refusal, ...duplicate})
      expect(computerUseSummary([{...request, status:'resolved', ...decision},host]).canContinue).toBe(false)
    }
  })
  test('advertised session grants are explicit and distinct from single grants', async () => {
    const card = mount(McpElicitationCard, {props:{message:request,host:'Office Mac'}})
    expect(card.text()).toContain('Office Mac')
    expect(card.emitted('respond')).toBeUndefined()
    await card.get('button.session').trigger('click')
    expect(card.emitted('respond')?.[0]).toEqual([request,'accept_session',{}])
    await card.setProps({message:{...request,elicitationSession:false}})
    expect(card.find('button.session').exists()).toBe(false)
    await card.get('button.submit').trigger('click')
    expect(card.emitted('respond')?.[1]?.[1]).toBe('accept')
    await card.setProps({message:{...request,mcpServer:'other'}})
    expect(card.find('button.session').exists()).toBe(false)
  })
  test('unconfirmed requests allow only sync', async () => {
    const card = mount(McpElicitationCard, {props:{message:{...request,resultUnknown:true},disabledReason:'Unknown'}})
    await card.get('button.session').trigger('click')
    expect(card.emitted('respond')).toBeUndefined()
    await card.get('.interaction-readiness button').trigger('click')
    expect(card.emitted('resync')).toHaveLength(1)
  })
  test('separates channels and offers only an explicit draft on a writable, idle host',async () => {
    const messages = [observation('desktop_ok'),host]
    expect(computerUseSummary(messages)).toMatchObject({desktop:'ok',chrome:'unavailable',canContinue:true})
    const card = mount(ComputerUseStatus,{props:{host:'Office Mac',messages,writable:true,busy:true}})
    expect(card.get('button').attributes('disabled')).toBeDefined()
    await card.setProps({busy:false})
    await card.get('button').trigger('click')
    expect(card.emitted('draft')).toEqual([[true]])
    await card.setProps({writable:false})
    expect(card.find('button').exists()).toBe(false)
    expect(computerUseSummary([])).toMatchObject({desktop:'unknown',chrome:'unknown',plugin:'unknown'})
  })
  test('denial, pending, cancellation and policy blocks never offer a fallback', () => {
    for(const message of [request,{...request,status:'resolved',action:'cancel'},observation('denied'),observation('blocked')])
      expect(computerUseSummary([message,host])).toMatchObject({canCheck:false,canContinue:false})
    expect(computerUseSummary([host,observation('desktop_pipe_failed')]).canContinue).toBe(false)
    expect(computerUseSummary([host,observation('chrome_ok')]).chrome).toBe('ok')
  })
  test('final stream completion cannot override explicit tool errors',()=>{
    expect(toolOutcome({payload:{status:'failed'}},'completed')).toBe('failed')
    expect(toolOutcome({is_error:true},'completed')).toBe('failed')
    expect(toolOutcome({},'running')).toBe('running')
  })
})
