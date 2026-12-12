import { describe, expect, test, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ToolCallGroup from '../ToolCallGroup.vue'

function completed(tool: string, callId: string, inputDesc: string, output = 'ok') {
  return {
    id: callId,
    type: 'tool_call',
    call_id: callId,
    tool,
    input: { path: inputDesc },
    inputDesc,
    output,
    status: 'completed',
  }
}

describe('ToolCallGroup', () => {
  test('collapses completed calls into one summary and reveals compact rows on demand', async () => {
    const messages = [
      completed('Read', 'read-1', 'src/App.vue', 'file contents'),
      completed('Grep', 'grep-1', 'tool-card', '4 matches'),
    ]
    const wrapper = mount(ToolCallGroup, { props: { messages } })

    expect(wrapper.get('.tool-group-trigger').attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('.tool-group-title').text()).toContain('2')
    expect(wrapper.find('.tool-group-body').exists()).toBe(false)

    await wrapper.get('.tool-group-trigger').trigger('click')

    expect(wrapper.get('.tool-group-trigger').attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('[data-tool-detail-toggle]')).toHaveLength(2)
  })

  test('restores an explicitly expanded completed group on return', async () => {
    const messages = [completed('Read', 'read-1', 'src/App.vue')]
    const wrapper = mount(ToolCallGroup, { props: { messages, expanded: true } })
    expect(wrapper.get('.tool-group-trigger').attributes('aria-expanded')).toBe('true')
    await wrapper.get('.tool-group-trigger').trigger('click')
    expect(wrapper.emitted('change-expanded')).toEqual([[false]])
    wrapper.unmount()
  })

  test('applies an expanded state restored after the tool has rendered', async () => {
    const wrapper = mount(ToolCallGroup, { props: { messages: [completed('Read', 'read-1', 'src/App.vue')] } })
    expect(wrapper.get('.tool-group-trigger').attributes('aria-expanded')).toBe('false')
    await wrapper.setProps({ expanded: true })
    expect(wrapper.get('.tool-group-trigger').attributes('aria-expanded')).toBe('true')
    wrapper.unmount()
  })

  test('shows one tool detail at a time and switches between input and output', async () => {
    const wrapper = mount(ToolCallGroup, {
      props: {
        messages: [
          completed('Read', 'read-1', 'src/App.vue', 'first output'),
          completed('Bash', 'bash-1', 'npm test', 'second output'),
        ],
      },
    })
    await wrapper.get('.tool-group-trigger').trigger('click')
    const rows = wrapper.findAll('[data-tool-detail-toggle]')

    await rows[0].trigger('click')
    expect(rows[0].attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-tool-detail="read-1"]').isVisible()).toBe(true)

    await wrapper.get('[data-tool-detail="read-1"] [data-detail-tab="output"]').trigger('click')
    expect(wrapper.get('[data-tool-detail="read-1"] [data-detail-panel="output"]').text()).toContain('first output')
    expect(wrapper.get('[data-tool-detail="read-1"] [data-detail-panel="input"]').attributes()).toHaveProperty('hidden')

    await rows[1].trigger('click')
    expect(rows[0].attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('[data-tool-detail="read-1"]').exists()).toBe(false)
    expect(rows[1].attributes('aria-expanded')).toBe('true')
  })

  test.each([
    ['running', 'running'],
    ['timeout', 'attention'],
    ['unknown', 'attention'],
    ['error', 'error'],
    ['failed', 'error'],
  ])('starts %s calls collapsed with a visible count and status', (status, tone) => {
    const call = { ...completed('Bash', 'bash-1', 'npm test', ''), status }
    const wrapper = mount(ToolCallGroup, { props: { messages: [call] } })
    const trigger = wrapper.get('.tool-group-trigger')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(trigger.get('.tool-group-count').text()).toBe('1')
    expect(trigger.get('.tool-group-status').classes()).toContain(tone)
    expect(trigger.get('.tool-group-status').text()).not.toBe('')
    expect(trigger.find('.tool-group-spinner').exists()).toBe(status === 'running')
    expect(wrapper.find('.tool-group-body').exists()).toBe(false)
    wrapper.unmount()
  })

  test('updates the closed summary as new calls arrive and settle independently', async () => {
    const read = completed('Read', 'read-1', 'src/App.vue')
    const cmd = completed('Bash', 'bash-1', 'npm test')
    const wrapper = mount(ToolCallGroup, { props: { messages: [read] } })
    const trigger = wrapper.get('.tool-group-trigger')

    await wrapper.setProps({ messages: [read, { ...cmd, status: 'running' }] })
    expect(trigger.get('.tool-group-count').text()).toBe('2')
    expect(trigger.get('.tool-group-status').classes()).toContain('running')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    await wrapper.setProps({ messages: [{ ...read, status: 'failed' }, { ...cmd, status: 'running' }] })
    expect(trigger.get('.tool-group-status').classes()).toContain('running')
    await wrapper.setProps({ messages: [{ ...read, status: 'failed' }, cmd] })
    expect(trigger.get('.tool-group-status').classes()).toContain('error')
    expect(trigger.find('.tool-group-spinner').exists()).toBe(false)
    expect(wrapper.find('.tool-group-body').exists()).toBe(false)
    expect(wrapper.emitted('change-expanded')).toBeUndefined()
    wrapper.unmount()
  })

  test('keeps a user-opened output visible at completion and honors a manual collapse', async () => {
    const cmd = completed('Bash', 'bash-1', 'npm test', 'tests passed')
    const running = { ...cmd, output: '', status: 'running' }
    const wrapper = mount(ToolCallGroup, { props: { messages: [running] } })
    const trigger = wrapper.get('.tool-group-trigger')
    await trigger.trigger('click')
    await wrapper.get('[data-tool-detail-toggle]').trigger('click')
    await wrapper.get('[data-detail-tab="output"]').trigger('click')

    await wrapper.setProps({ messages: [cmd] })
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(trigger.get('.tool-group-status').classes()).toContain('completed')
    expect(wrapper.get('[data-detail-panel="output"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-detail-panel="output"]').text()).toContain('tests passed')

    await trigger.trigger('click')
    await wrapper.setProps({ messages: [cmd, { ...running, call_id: 'bash-2' }] })
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(wrapper.emitted('change-expanded')).toEqual([[true], [false]])
    wrapper.unmount()
  })

  test('expands long output and copies the complete value', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const output = Array.from({ length: 30 }, (_, index) => 'line ' + (index + 1)).join('\n')
    const wrapper = mount(ToolCallGroup, {
      props: { messages: [completed('Read', 'read-1', 'src/App.vue', output)] },
    })
    await wrapper.get('.tool-group-trigger').trigger('click')
    await wrapper.get('[data-tool-detail-toggle]').trigger('click')
    await wrapper.get('[data-detail-tab="output"]').trigger('click')

    const outputBlock = wrapper.get('.tool-detail-output')
    expect(outputBlock.classes()).toContain('collapsed')
    await wrapper.get('[data-output-expand]').trigger('click')
    expect(outputBlock.classes()).not.toContain('collapsed')

    await wrapper.get('[data-detail-copy]').trigger('click')
    expect(writeText).toHaveBeenCalledWith(output)
    expect(wrapper.get('[data-detail-copy]').text()).toMatch(/^(已复制|Copied)$/)
  })

  test('closes the open tool detail with Escape', async () => {
    const wrapper = mount(ToolCallGroup, {
      props: { messages: [completed('Read', 'read-1', 'src/App.vue', 'file contents')] },
    })
    await wrapper.get('.tool-group-trigger').trigger('click')
    await wrapper.get('[data-tool-detail-toggle]').trigger('click')
    expect(wrapper.find('[data-tool-detail="read-1"]').exists()).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('[data-tool-detail="read-1"]').exists()).toBe(false)
  })

  test('returns focus to the tool row when the detail close button is used', async () => {
    const wrapper = mount(ToolCallGroup, {
      attachTo: document.body,
      props: { messages: [completed('Read', 'read-1', 'src/App.vue', 'file contents')] },
    })
    await wrapper.get('.tool-group-trigger').trigger('click')
    const row = wrapper.get('[data-tool-detail-toggle]')
    await row.trigger('click')

    await wrapper.get('.tool-detail-close').trigger('click')
    await wrapper.vm.$nextTick()

    expect(wrapper.find('[data-tool-detail="read-1"]').exists()).toBe(false)
    expect(document.activeElement).toBe(row.element)
    wrapper.unmount()
  })

  test('copies the execution summary from the group footer', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const wrapper = mount(ToolCallGroup, {
      props: {
        messages: [
          completed('Read', 'read-1', 'src/App.vue', 'file contents'),
          completed('Bash', 'bash-1', 'npm test', 'tests passed'),
        ],
      },
    })
    await wrapper.get('.tool-group-trigger').trigger('click')
    await wrapper.get('[data-copy-summary]').trigger('click')

    expect(writeText).toHaveBeenCalledOnce()
    expect(writeText.mock.calls[0][0]).toContain('src/App.vue')
    expect(writeText.mock.calls[0][0]).toContain('npm test')
  })
})
