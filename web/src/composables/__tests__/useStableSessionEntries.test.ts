import { effectScope, nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { useStableSessionEntries } from '../useStableSessionEntries'

function row(id: string, status = 'running') {
  return { kind: 'session', session_id: id, status, last_activity_at: '2026-10-01T00:00:00Z' }
}

function fixture(owner: string) {
  const rows = ref([row('A'), row('B'), row('C'), row('D', 'idle')])
  const pages = ref([row('A'), row('B')]) // C is beyond a project page
  const filter = ref(''), fresh = ref(true)
  const scope = effectScope()
  const list = scope.run(() => useStableSessionEntries({
    scope: () => owner, viewKey: () => filter.value, enabled: () => true, fresh: () => fresh.value,
    sessions: () => rows.value, entries: () => pages.value, matches: s => s.session_id !== filter.value,
  }))!
  const ids = () => list.entries.value.filter(s => s.__inProgress).map(s => s.session_id)
  return { rows, pages, fresh, filter, list, ids, scope }
}

describe('personal session order within a browser tab', () => {
  it('keeps the first visible order across activity, reordered snapshots, filters and reconnects', async () => {
    const f = fixture('order')
    try {
      for (let i = 0; i < 100; i++) {
        f.rows.value = [...f.rows.value].reverse()
        f.rows.value.find(r => r.session_id === 'B')!.status = i % 2 ? 'waiting_approval' : 'busy'
        await nextTick()
        expect(f.ids()).toEqual(['A','B','C'])
      }
      f.filter.value = 'A'
      await nextTick()
      expect(f.ids()).toEqual(['B','C'])
      f.fresh.value = false
      f.rows.value.find(r => r.session_id === 'B')!.status = 'disconnected'
      await nextTick()
      f.filter.value = ''
      f.fresh.value = true
      await nextTick()
      expect(f.ids()).toEqual(['A','B','C'])
      f.rows.value.find(r => r.session_id === 'A')!.status = 'idle'
      f.rows.value.find(r => r.session_id === 'D')!.status = 'running'
      await nextTick()
      f.rows.value.find(r => r.session_id === 'A')!.status = 'running'
      await nextTick()
      expect(f.ids()).toEqual(['B','C','D','A'])
    } finally { f.scope.stop() }
  })
  it('holds a touch target through a delayed compatibility click', async () => {
    const f = fixture('touch')
    vi.useFakeTimers()
    const container = document.createElement('div')
    const target = container.appendChild(document.createElement('button'))
    target.dataset.sessionRow = 'B'
    try {
      container.addEventListener('pointerdown', event => f.list.interaction.pointerdown(event as PointerEvent))
      container.addEventListener('click', event => f.list.interaction.clickCapture(event as MouseEvent), true)
      target.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      const up = Object.assign(new Event('pointerup'), { pointerType: 'touch' })
      window.dispatchEvent(up)
      f.rows.value[0]!.status = 'completed'
      await vi.advanceTimersByTimeAsync(300)
      await nextTick()
      expect(f.ids()).toEqual(['A', 'B', 'C'])
      target.click()
      await nextTick()
      expect(f.ids()).toEqual(['B', 'C'])
    } finally {
      f.scope.stop()
      vi.useRealTimers()
    }
  })
  it('holds position but updates the status above an open menu; removes revoked members immediately', async () => {
    const f = fixture('menu')
    try {
      f.list.holdMenu('B')
      f.rows.value[0]!.status = 'completed'
      await nextTick()
      expect(f.ids()).toEqual(['A','B','C'])
      expect(f.list.entries.value.find(e => e.session_id === 'A')?.status).toBe('completed')
      f.list.holdMenu(null)
      await nextTick()
      expect(f.ids()).toEqual(['B','C'])
      f.list.holdMenu('B')
      f.rows.value = f.rows.value.filter(r => r.session_id !== 'B')
      f.pages.value = f.pages.value.filter(r => r.session_id !== 'B')
      await nextTick()
      expect(f.list.entries.value.some(e => e.session_id === 'B')).toBe(false)
    } finally { f.scope.stop() }
  })
})
