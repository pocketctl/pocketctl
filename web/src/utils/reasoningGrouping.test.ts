import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SubAgentFoldGroup from '../components/messages/SubAgentFoldGroup.vue'
import { groupReasoning, prependReasoningHistory, reasoningDisclosure } from './reasoningGrouping'
import { historyPreview } from '../services/sessionCacheProjection'

const part = (id: string, metadata = {}) => ({ id, role: 'agent', type: 'agent_reasoning', content: id, ...metadata })

describe('reasoning disclosure', () => {
  it('respects turn, source turn, lane, actor and content class in one routed timeline', () => {
    for (const field of ['turn_id', 'source_turn_id', 'flow_scope', 'actor_scope', 'content_class']) {
      const messages = [part('a'), part('b'), part('c', { [field]: 'changed' })]
      const groups = groupReasoning(messages)
      expect([...groups.groups.values()].map(g => g.length)).toEqual([2, 1])
    }
  })

  it('keeps cache boundaries even when an intervening approval is absent from the preview', () => {
    const preview = historyPreview([part('a'), part('b'), { id: 'approval', type: 'approval_request' }, part('c')])
    expect(preview).toHaveLength(3)
    expect([...groupReasoning(preview).groups.values()].map(g => g.length)).toEqual([2, 1])
  })

  it('keeps one revised part when backward pages overlap across a tool', () => {
    const old = part('old', { partId: 'stable' }), current = { ...old, id: 'live', content: 'latest' }
    const tool = { ...part('tool'), type: 'tool_call' }
    const history = prependReasoningHistory([part('first'), old, tool], [current, part('after')])
    expect(history.map(row => row.id)).toEqual(['first', 'live', 'tool', 'after'])
    expect(history[1]).toBe(current)
  })

  it('uses the same disclosure in the inline subagent view with hidden tools', async () => {
    const wrapper = mount(SubAgentFoldGroup, { props: {
      agentId: 'child', title: 'Child', desc: '', agentType: 'codex', tokenUsage: null, parentTitle: 'Parent',
      showTools: false, messages: [part('first'), part('second'), { type: 'tool_call', tool: 'Read' }, part('third')],
    } })
    const cards = wrapper.findAll('.reasoning-card')
    expect(cards).toHaveLength(2)
    expect(cards[0].get('summary').text()).toMatch(/2 parts|2 段/)
    await cards[0].get('summary').trigger('click')
    expect(cards[0].findAll('p').map(p => p.text())).toEqual(['first', 'second'])
    expect(cards[1].find('p').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps an open card when prepending history and replacing local row IDs on replay', () => {
    const state = reasoningDisclosure()
    const last = part('recent', { partId: 'stable' })
    state.toggle([last])
    const group = [part('earlier'), { ...last, id: 'replayed' }]
    expect(state.isOpen(group)).toBe(true)
    state.toggle(group)
    expect(state.isOpen([last])).toBe(false)
  })
})
