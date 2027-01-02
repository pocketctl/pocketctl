import { expect, test, vi } from 'vitest'
import { handleClientFrame } from '../client-message-boundary.js'

test('a failure after dispatch is unknown, not retryable or replayed', async () => {
  const sent: string[] = []
  const route = vi.fn(async () => { throw new Error('private SQL') })
  await handleClientFrame({ readyState: 1, send: data => sent.push(data) }, 'original', route)
  expect(route).toHaveBeenCalledTimes(1)
  expect(sent.map(x => JSON.parse(x))).toEqual([{ type: 'error', code: 'result_unknown', retryable: false, request_id: 'original' }])
})

test('a close racing the error response cannot reject the listener', async () => {
  const socket = { readyState: 1, send: vi.fn(() => { throw new Error('closed') }) }
  await handleClientFrame(socket, null, () => { throw new Error('before promise') })
  socket.readyState = 3
  await handleClientFrame(socket, null, async () => { throw new Error('late') })
  expect(socket.send).toHaveBeenCalledTimes(1)
})
