import { mount } from '@vue/test-utils'
import { describe, expect, test, vi } from 'vitest'
import AttentionInboxDetail from '../AttentionInboxDetail.vue'
import AttentionInboxItemRow from '../AttentionInboxItemRow.vue'
import type { AttentionInboxContext, AttentionInboxItem } from '../../../types/attentionInbox'

vi.mock('../../../composables/useLocale', () => ({ useLocale: () => ({ t: (key: string) => key }) }))

function item(context: AttentionInboxContext, provider: AttentionInboxItem['provider'] = 'opencode'): AttentionInboxItem {
  return {
    item_id: 'synthetic-approval', revision: 1, provider, kind: 'approval', state: 'open',
    risk: { level: 'high', classification_incomplete: true, reasons: ['executes_command'] },
    daemon: { id: 'test-host', display_name: 'Test host' },
    session: { id: 'test-session', title: 'Command acceptance', status: 'waiting_approval' },
    request_id: 'test-request', title: 'Approval required', summary: '', context,
    allowed_actions: [], seen_at: null, snoozed_until: null, submitted_at: null,
    resolved_at: null, handled_at: null, expires_at: null, resolution: null, last_error: null,
    created_at: '2026-10-15T10:00:00Z', updated_at: '2026-10-15T10:00:00Z',
  }
}

function render(context: AttentionInboxContext, provider?: AttentionInboxItem['provider']) {
  return mount(AttentionInboxDetail, { props: { item: item(context, provider), actions: [], readOnly: false } })
}

test.each([['session_exited', 'attention.expired_exited'], ['session_archived', 'attention.expired_archived']])(
  'shows the reason for an expired approval from %s', async (reason, label) => {
    const wrapper = render({}, 'codex')
    await wrapper.setProps({ item: { ...item({}, 'codex'), state: 'expired', resolution: { source: 'session_lifecycle', reason } } })
    expect(wrapper.get('footer').text()).toContain(label)
    expect(wrapper.text()).not.toContain('attention.terminal_available')
    expect(wrapper.find('[data-action-id]').exists()).toBe(false)
  },
)

test.each([
  ['approval', 'Approval required', 'attention.approval_required'],
  ['question', 'Answer required', 'attention.answer_required'],
  ['question', 'Approval required', 'Approval required'],
  ['approval', 'Answer required', 'Answer required'],
  ['question', 'Which branch?', 'Which branch?'],
] as const)('localizes only the projector title of a %s (%s)', (kind, title, expected) => {
  const original = { ...item({}, 'codex'), kind, title, summary: 'Answer required' }
  const detail = mount(AttentionInboxDetail, { props: { item: original, actions: [], readOnly: false } })
  const row = mount(AttentionInboxItemRow, { props: { item: original } })
  expect(detail.get('h2').text()).toBe(expected)
  expect(row.get('.item-title').text()).toBe(expected)
  expect(detail.get('.detail-summary').text()).toBe('Answer required')
  expect(original.title).toBe(title)
})

describe('approval command context', () => {
  test('renders the production OpenCode nested command with the command label', () => {
    const wrapper = render({ command: '', permission_name: 'bash', input: { command: 'printf V055-GLM-ALLOW-OK' }, metadata: { command: 'printf V055-GLM-ALLOW-OK' } })
    expect(wrapper.get('.context-card code').text()).toBe('printf V055-GLM-ALLOW-OK')
    expect(wrapper.get('.context-card > span').text()).toBe('attention.command')
  })

  test('keeps the canonical command ahead of nested alternatives for Codex and OpenCode', () => {
    for (const provider of ['codex', 'opencode'] as const) {
      const wrapper = render({ command: 'printf canonical', input: { command: 'printf input' }, metadata: { command: 'printf metadata' } }, provider)
      expect(wrapper.get('code').text()).toBe('printf canonical')
    }
  })

  test('preserves multiline and quoted command bytes and escapes HTML', () => {
    const command = '  printf "<img src=x onerror=alert(1)>"\nprintf "a  b"  '
    const wrapper = render({ input: { command }, metadata: { command: 'wrong command' } })
    expect(wrapper.get('code').element.textContent).toBe(command)
    expect(wrapper.find('code img').exists()).toBe(false)
  })

  test.each([null, [], 'bash', { command: 42 }, { command: {} }, { command: '  ' }])('uses metadata when input is invalid: %j', input => {
    const wrapper = render({ command: ' ', input, metadata: { command: 'printf metadata' } })
    expect(wrapper.get('code').text()).toBe('printf metadata')
    expect(wrapper.get('.context-card > span').text()).toBe('attention.command')
  })

  test('does not mistake permission patterns for an actual command', () => {
    const wrapper = render({ input: { command: {} }, metadata: [], permission_name: 'bash', patterns: ['printf *'], always_rules: ['*'] })
    expect(wrapper.get('code').text()).toBe('bash')
    expect(wrapper.get('.context-card > span').text()).toBe('attention.context')
  })

  test('retains non-command context and does not use OpenCode fallbacks for Codex', () => {
    const wrapper = render({ description: 'Choose a file', input: { command: 'unrelated' } }, 'codex')
    expect(wrapper.get('code').text()).toBe('Choose a file')
    expect(render({}).find('.context-card').exists()).toBe(false)
  })

  test('updates both command and label when selecting another item', async () => {
    const wrapper = render({ input: { command: 'printf first' } })
    await wrapper.setProps({ item: { ...item({ metadata: { command: 'printf second' } }), item_id: 'second' } })
    expect(wrapper.get('code').text()).toBe('printf second')
    await wrapper.setProps({ item: item({ description: 'File access' }) })
    expect(wrapper.get('code').text()).toBe('File access')
    expect(wrapper.get('.context-card > span').text()).toBe('attention.context')
  })
})


describe('approval provider identity', () => {
  test.each([
    ['claude-code', 'Claude Code'], ['dsh', 'DeepSeek Harness'], ['codex', 'Codex'], ['opencode', 'OpenCode'],
  ] as const)('shows %s consistently in the list and approval detail', (provider, label) => {
    const approval = item({}, provider)
    const row = mount(AttentionInboxItemRow, { props: { item: approval } })
    const detail = render({}, provider)
    expect(row.get('.item-kicker strong').text()).toBe(label)
    expect(detail.get('.detail-meta').text()).toBe(`${label} · Test host · Command acceptance`)
  })
})

test('distinguishes missing request identity from an unconfirmed submission', async () => {
  const wrapper = render({}, 'codex')
  const unknown = { ...item({}, 'codex'), state: 'result_unknown' as const }
  await wrapper.setProps({ item: unknown })
  expect(wrapper.get('.risk-tag').text()).toBe('attention.risk_level.high · attention.type.approval')
  expect(wrapper.text()).toContain('attention.request_unverified')
  expect(wrapper.text()).not.toContain('attention.result_unknown_help')
  expect(wrapper.text()).not.toContain('interaction.check_result')
  expect(wrapper.find('[data-action-id]').exists()).toBe(false)
  await wrapper.get('.unknown-note button').trigger('click')
  expect(wrapper.emitted('verify')).toHaveLength(1)
  expect(wrapper.emitted('submit')).toBeUndefined()
  await wrapper.setProps({ item: { ...unknown, submitted_at: unknown.updated_at } })
  expect(wrapper.text()).toContain('attention.result_unknown_help')
  expect(wrapper.text()).toContain('interaction.check_result')
  expect(wrapper.text()).not.toContain('attention.request_unverified')
  expect(wrapper.find('[data-action-id]').exists()).toBe(false)
})

test('unconfirmed result offers read-only checks and a neutral close is not approval', async () => {
  const wrapper = render({}, 'codex')
  await wrapper.setProps({pending:true})
  expect(wrapper.text()).toContain('interaction.check_result')
  expect(wrapper.find('[data-action-id]').exists()).toBe(false)
  await wrapper.get('.unknown-note button').trigger('click')
  expect(wrapper.emitted('verify')).toHaveLength(1)
  const resolved = {...item({},'codex'), state:'resolved' as const}
  await wrapper.setProps({pending:false, item:{...resolved, resolution:{source:'daemon'}}})
  expect(wrapper.text()).toContain('interaction.handled')
  expect(wrapper.text()).not.toContain('approval.allowed')
  await wrapper.setProps({item:{...resolved,resolution:{source:'daemon',action:'reject'}}})
  expect(wrapper.text()).toContain('approval.denied')
})

describe('guidance reflects the current request and available actions', () => {
  test.each([
    ['question', 'open', 'question_view_only'],
    ['approval', 'open', 'approval_view_only'],
    ['question', 'submitting', 'question_review'],
    ['approval', 'submitting', 'approval_review'],
    ['question', 'result_unknown', 'check_validity'],
    ['question', 'snoozed', 'reminded_later'],
  ] as const)('%s in %s', (kind, state, key) => {
    const wrapper = mount(AttentionInboxDetail, { props: {
      item: { ...item({}), kind, state }, actions: [], readOnly: state === 'open',
    } })
    expect(wrapper.get('footer span').text()).toBe('attention.' + key)
    expect(wrapper.find('[data-action-id]').exists()).toBe(false)
  })

  test('question help changes on submit, result and expiry without offering approval', async () => {
    const q = { ...item({}), kind: 'question' as const }
    const answer = { id: 'answer', style: 'primary', destructive: false, label_key: 'answer' } as const
    const decline = { id: 'reject', style: 'danger', destructive: true, label_key: 'reject' } as const
    const wrapper = mount(AttentionInboxDetail, { props: { item: q, actions: [answer, decline], readOnly: false } })
    expect(wrapper.get('footer span').text()).toBe('attention.question_decision')
    expect(wrapper.get('[data-action-id="reject"]').text()).toBe('question.reject')
    await wrapper.setProps({ actions: [answer] })
    expect(wrapper.get('footer span').text()).toBe('attention.answer_only')
    await wrapper.setProps({ actions: [decline] })
    expect(wrapper.get('footer span').text()).toBe('attention.decline_only')
    await wrapper.setProps({ pending: true })
    expect(wrapper.get('footer span').text()).toBe('attention.question_review')
    await wrapper.setProps({ item: { ...q, state: 'result_unknown', submitted_at: q.updated_at }, pending: false, actions: [] })
    expect(wrapper.get('footer span').text()).toBe('attention.question_review')
    await wrapper.setProps({ item: { ...q, state: 'resolved', resolution: { source: 'daemon', rejected: false } } })
    expect(wrapper.text()).toContain('question.answered')
    expect(wrapper.find('footer span').exists()).toBe(false)
    await wrapper.setProps({ item: { ...q, state: 'expired', resolution: { source: 'session_lifecycle', reason: 'session_archived' } } })
    expect(wrapper.get('footer span').text()).toBe('attention.question_expired_archived')
    await wrapper.setProps({ item: { ...q, state: 'expired' } })
    expect(wrapper.get('footer span').text()).toBe('continuity.expired')
    await wrapper.setProps({ item: item({}), actions: [decline] })
    expect(wrapper.get('footer span').text()).toBe('attention.approval_decision')
    expect(wrapper.get('[data-action-id="reject"]').text()).toBe('attention.action.reject')
  })
})
