import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import SessionAdoptionNotice from '../SessionAdoptionNotice.vue'

it('shows permission help without retrying and clears it when the reason changes', async () => {
  const wrapper = mount(SessionAdoptionNotice, {
    attachTo: document.body,
    props: { state: 'permission_denied', actions: ['adopt'], confirming: false },
  })
  const help = wrapper.get('button[aria-controls]')
  const tip = wrapper.get('.permission-tip')
  expect(help.attributes('aria-controls')).toBe(tip.attributes('id'))
  expect(tip.isVisible()).toBe(false)
  await help.trigger('click')
  expect(help.attributes('aria-expanded')).toBe('true')
  expect(tip.isVisible()).toBe(true)
  expect(tip.text()).toContain('--allow-dangerous-remote-permissions')
  expect(wrapper.emitted('act')).toBeUndefined()
  await wrapper.setProps({ state: 'active_writer' })
  expect(wrapper.find('button[aria-controls]').exists()).toBe(false)
  await wrapper.setProps({ state: 'permission_denied' })
  expect(wrapper.get('.permission-tip').isVisible()).toBe(false)
  wrapper.unmount()
})
