import { expect, test } from 'vitest'
import { extendWarmPages, type HistoryPage } from '../warmHistory'

const page = (id: number, bytes = 100, events: any[] = [{}]): HistoryPage => ({
  proof: { first: id, last: id, count: 1, version: 'a'.repeat(64) }, bytes, events,
})

test('bounded windows retain the newest contiguous suffix on either edge', () => {
  const pages = Array.from({ length: 32 }, (_, i) => page(i + 2))
  expect(extendWarmPages(pages, page(1), true)).toEqual(pages)
  expect(extendWarmPages(pages, page(34), false)).toEqual([...pages.slice(1), page(34)])
  expect(extendWarmPages(pages, undefined, true)).toEqual(pages)
  expect(extendWarmPages(pages, undefined, false)).toBeUndefined()
  expect(extendWarmPages(pages, page(33), false)).toBeUndefined()
  expect(extendWarmPages([page(1, 2000000)], page(2, 2000000), false)).toEqual([page(2, 2000000)])
  expect(extendWarmPages([page(1)], page(2, 3000000), false)).toBeUndefined()
})

test('rejects truncated prefixes even when the continuation starts in a later page', () => {
  const part = page(1, 1500000, [{ stream_id:'s', chunk_seq:0 }])
  const end = page(3, 900000, [{ payload: { stream_id:'s', chunk_seq:1 } }])
  expect(extendWarmPages([part, page(2)], end, false)).toBeUndefined()
  expect(extendWarmPages([page(2), end], part, true)).toBeUndefined()
  expect(extendWarmPages([part], end, false)).toBeUndefined()
})
