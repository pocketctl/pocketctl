import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import { replyBounds, useReplyWindow } from './useReplyWindow'

describe('variable-height reply window', () => {
  it('mounts the correct spacer after a scrollbar drag across an unusually tall reply', async () => {
    const rows = ref(Array.from({length:100}, (_,i) => ({
      id:String(i), kind:'message' as const, partial:false, messages:[{id:String(i),type:'user_text'}],
    })))
    const container = ref<HTMLElement|null>(null)
    let window!: ReturnType<typeof useReplyWindow>
    const wrapper = mount(defineComponent({setup() {
      window = useReplyWindow(rows, container, ref('test'))
      return () => h('div', {ref:container}, window.layout.value.visible.map(row =>
        h('div', {key:row.id, 'data-window-id':row.id, 'data-window-row':row.id})))
    }}))
    try {
      const el = container.value!
      Object.defineProperties(el, {clientHeight:{value:400},clientWidth:{value:640},scrollHeight:{value:38514}})
      window.resize()
      window.reveal('0')
      await nextTick()
      // Scroll into the lower spacer, so the measured 30,000px first row
      // becomes part of the upper spacer.
      el.scrollTop = 35000
      function position() {
        for (const node of el.querySelectorAll<HTMLElement>('[data-window-row]')) {
          const index = Number(node.dataset.windowRow)
          const height = index === 0 ? 30000 : 72
          node.getBoundingClientRect = () => {
            const top = (index ? 30014 + (index-1)*86 : 0) - el.scrollTop
            return { top, bottom:top+height, height } as DOMRect
          }
        }
      }
      position()
      expect(window.onScroll()).toBe(true)
      await nextTick()
      expect(window.layout.value.start).toBeGreaterThan(40)
      // 55% of total scroll height maps into the currently mounted range
      // proportionally, but is actually deep inside the first row.
      el.scrollTop = 21000
      position()
      expect(window.onScroll()).toBe(true)
      await nextTick()
      expect(window.layout.value.start).toBe(0)
      position()
      const rect = el.querySelector<HTMLElement>('[data-window-id="0"]')!.getBoundingClientRect()
      expect(rect.top).toBeLessThanOrEqual(0)
      expect(rect.bottom).toBeGreaterThan(0)
      // A top jump must preserve the scroll offset even if the first
      // message starts 129px below the viewport's leading edge.
      window.reveal('85')
      await nextTick()
      el.scrollTop = 2
      el.getBoundingClientRect = () => ({ top: -127 } as DOMRect)
      position()
      expect(window.onScroll()).toBe(true)
      await nextTick()
      expect(window.layout.value.start).toBe(0)
      expect(el.scrollTop).toBe(2)
    } finally { wrapper.unmount() }
  })

  it('keeps short lists and unmeasured layouts intact', () => {
    expect(replyBounds(80, 40, 800)).toEqual({ start:0, end:80 })
    expect(replyBounds(262, 250, 0)).toEqual({ start:0, end:262 })
  })
  it('bounds the DOM independently of total history and includes either edge', () => {
    for (const length of [81, 262, 10000]) {
      for (const focus of [0, 9, 44, length - 1]) {
        const range = replyBounds(length, focus, 900)
        expect(range.start).toBeLessThanOrEqual(focus)
        expect(range.end).toBeGreaterThan(focus)
        expect(range.end - range.start).toBeLessThanOrEqual(32)
        expect(range.start).toBeGreaterThanOrEqual(0)
        expect(range.end).toBeLessThanOrEqual(length)
      }
    }
  })
})
