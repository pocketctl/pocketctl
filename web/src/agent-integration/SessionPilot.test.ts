// @vitest-environment happy-dom
import { test, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import SessionPilot from './SessionPilot.vue'

test('session action, explicit check selection, reset on switch, unknown stops retry',async()=>{
  const ui=mount(SessionPilot,{props:{scopeKey:'a',locale:'zh',im:'bound',checks:['unit'],review:'select'}})
  await ui.get('button').trigger('click')
  expect(ui.emitted('action')).toEqual([['subscribe']])
  await ui.get('input').setValue(true)
  await ui.findAll('fieldset')[1].get('button').trigger('click')
  expect(ui.emitted('confirm')).toEqual([[['unit']]])
  await ui.setProps({scopeKey:'b',locale:'en',im:'result_unknown',review:'stopped'})
  expect(ui.get('input').element.checked).toBe(false)
  expect(ui.text()).toContain('Unknown outcome')
  expect(ui.text()).toContain('Stopped')
  await ui.get('button').trigger('click')
  expect(ui.emitted('action')?.[1]).toEqual(['unsubscribe'])
})
test('failure can be returned, stale cannot',async()=>{
  const row={check_id:'unit',status:'failed' as const,checked_at:null,commit_sha:'a'.repeat(40),trusted:false}
  const ui=mount(SessionPilot,{props:{locale:'en',scopeKey:'a',report:{source:'host',rows:[row]}}})
  await ui.get('button').trigger('click')
  expect(ui.emitted('action')).toEqual([['return']])
  await ui.setProps({report:{source:'host',rows:[{...row,status:'stale'}]}})
  expect(ui.find('button').exists()).toBe(false)
  expect(ui.text()).toContain('Outdated')
})
