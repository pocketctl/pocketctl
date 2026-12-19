import { effectScope, nextTick, ref } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import { useSessionMessageQueue } from '../useSessionMessageQueue'

function setup() {
  const scope = effectScope()
  const account = ref('a')
  const online = ref(true)
  const draft = ref('follow up')
  const send = vi.fn((_message: Record<string, unknown>) => true)
  const queue = scope.run(() => useSessionMessageQueue(ref('s'), account, ref(true), online, draft, send))!
  const last = () => send.mock.calls.at(-1)![0]
  const receive = (msg: object) => queue.receive({session_id:'s', ...msg})
  const snapshot = (version: number, request_id?: unknown) => receive({request_id, version, items:[]})
  return { scope, queue, account, online, draft, send, last, receive, snapshot }
}

afterEach(() => vi.useRealTimers())

test('a failed refresh requires a current snapshot and ignores replies from the previous account', async () => {
  const { scope, queue, account, last, receive, snapshot } = setup()
  try {
    const prior = last().request_id
    account.value = 'b'
    await nextTick()
    snapshot(42, prior)
    expect(queue.ready.value).toBe(false)
    snapshot(7, last().request_id)
    queue.refresh()
    receive({request_id:last().request_id, error:'queue_result_unknown'})
    queue.refresh()
    const retry = last().request_id
    receive({request_id:retry, version:8})
    snapshot(6, retry)
    expect(queue.error.value).toBe('session.queue.read_failed')
    snapshot(7, retry)
    expect(queue.error.value).toBe('')
    queue.refresh()
    const lost = last().request_id
    snapshot(8)
    receive({request_id:lost, error:'queue_unavailable'})
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})

test('an unknown submission retries the original ID and never clears a newer draft on a read or broadcast', async () => {
  vi.useFakeTimers()
  const { scope, queue, draft, last, receive, snapshot } = setup()
  try {
    snapshot(1, last().request_id)
    queue.refresh()
    const read = last().request_id
    queue.submit('enqueue', {content:draft.value})
    const submission = last()
    receive({request_id:submission.request_id, error:'queue_result_unknown'})
    snapshot(2, read)
    snapshot(2)
    expect(queue.error.value).toBe('session.queue.checking')
    expect(draft.value).toBe('follow up')
    draft.value = 'new draft'
    await vi.advanceTimersByTimeAsync(5000)
    expect(last()).toEqual(submission)
    snapshot(2, submission.request_id)
    expect(queue.error.value).toBe('')
    expect(queue.pending.value).toBeUndefined()
    expect(draft.value).toBe('new draft')
  } finally { scope.stop() }
})

test('rejected submissions, edit errors and transport failures are distinct and can be refreshed', () => {
  const { scope, queue, draft, last, receive, snapshot, send } = setup()
  try {
    snapshot(1)
    queue.submit('steer', {content:draft.value})
    receive({request_id:last().request_id, error:'queue_limit'})
    snapshot(2)
    expect(queue.error.value).toBe('session.queue.submit_failed')
    expect(draft.value).toBe('follow up')
    queue.refresh()
    snapshot(2, last().request_id)
    expect(queue.error.value).toBe('')
    queue.submit('cancel', {item_id:'old'})
    receive({request_id:last().request_id, error:'already_started'})
    expect(queue.error.value).toBe('session.queue.failed')
    send.mockReturnValueOnce(false)
    queue.refresh()
    expect(queue.error.value).toBe('session.queue.read_failed')
    snapshot(3)
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})

test('a reconnect reads back an interrupted edit without repeating it', async () => {
  const { scope, queue, online, last, send, snapshot } = setup()
  try {
    snapshot(1)
    queue.submit('cancel', {item_id:'old'})
    online.value = false
    await nextTick()
    online.value = true
    await nextTick()
    expect(last().action).toBe('read')
    snapshot(2, last().request_id)
    expect(send.mock.calls.map(([msg]) => msg.action)).toEqual(['read','cancel','read'])
    expect(queue.ready.value).toBe(true)
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})
