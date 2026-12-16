// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, test, vi } from 'vitest'

test('only a current same-origin window within the registration can request activation', async () => {
  const listeners = new Map<string, (event: unknown) => void>()
  const get = vi.fn()
  const skipWaiting = vi.fn()
  const origin = 'https://pocketctl.example'
  runInNewContext(readFileSync(new URL('../../../public/sw.js', import.meta.url), 'utf8')
    .replace(/^import[^\n]+\n/, ''), {
    URL,
    self: {
      addEventListener: (type: string, callback: (event: unknown) => void) => listeners.set(type, callback),
      clients: { get }, skipWaiting, location: { origin }, registration: { scope: origin + '/app/' },
    },
  })
  const dispatch = async (override = {}) => {
    const pending: Promise<unknown>[] = []
    listeners.get('message')!({
      origin, source: { type: 'window', id: 'app-tab' }, data: { type: 'SKIP_WAITING' }, ...override,
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    })
    await Promise.all(pending)
  }
  await dispatch({ origin: 'https://elsewhere.example' })
  await dispatch({ source: { type: 'worker', id: 'app-tab' } })
  expect(get).not.toHaveBeenCalled()
  for (const client of [
    undefined,
    { type: 'window', url: origin + '/other/' },
    { type: 'window', url: 'https://elsewhere.example/app/' },
  ]) {
    get.mockResolvedValue(client)
    await dispatch()
  }
  expect(skipWaiting).not.toHaveBeenCalled()
  get.mockResolvedValue({ type: 'window', url: origin + '/app/' })
  await dispatch()
  expect(get).toHaveBeenLastCalledWith('app-tab')
  expect(skipWaiting).toHaveBeenCalledOnce()
})
