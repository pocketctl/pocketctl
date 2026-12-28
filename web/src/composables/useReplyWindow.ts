import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ReplyGroup } from '../utils/replyProjection'

/** Keep complete replies together. Hidden spans reserve their measured height,
 * including the gap between adjacent flex items. Never split a tool group. */
export function replyBounds(length: number, center: number, height: number) {
  if (length <= 80 || height <= 0) return { start: 0, end: length }
  const ahead = Math.max(10, Math.ceil(height / 55))
  const count = ahead + 14
  const start = Math.max(0, Math.min(length - count, center - 8))
  return { start, end: Math.min(length, start + count) }
}

export function useReplyWindow<T extends ReplyGroup>(
  rows: Readonly<Ref<T[]>>, container: Readonly<Ref<HTMLElement | null>>, context: Readonly<Ref<string>>,
) {
  const heights = new WeakMap<object, { width: number; height: number }>()
  const pivot = ref<string>()
  const extent = ref({ width: 0, height: 0, gap: 14 })
  let observer: ResizeObserver | undefined
  watch(context, () => { pivot.value = undefined }, { flush: 'sync' })
  function resize() {
    const el = container.value
    if (!el || !el.clientHeight || !el.clientWidth) return
    if (extent.value.width !== el.clientWidth || extent.value.height !== el.clientHeight) {
      extent.value = { width: el.clientWidth, height: el.clientHeight, gap: parseFloat(getComputedStyle(el).rowGap) || 14 }
    }
  }
  watch(container, resize, { flush: 'post' })
  function size(row: T) {
    const measured = heights.get(row.messages[0])
    const { width, gap } = extent.value
    return (measured?.width === width ? measured.height : row.kind === 'message' ? 72 : 175) + gap
  }
  const layout = computed(() => {
    const all = rows.value
    const { height, gap } = extent.value
    const focus = pivot.value
    const index = focus && all.length > 80
      ? all.findIndex(row => row.messages.some(m => String(m.id) === focus)) : -1
    const { start, end } = replyBounds(all.length, index < 0 ? all.length - 1 : index, height)
    let before = 0, after = 0
    for (let i = 0; i < start; ++i) before += size(all[i])
    for (let i = end; i < all.length; ++i) after += size(all[i])
    return { start, end, before: Math.max(0, before - gap), after: Math.max(0, after - gap),
      active: !!(before || after), visible: before || after ? all.slice(start, end) : all }
  })

  function nodes() {
    return Array.from(container.value?.querySelectorAll<HTMLElement>('[data-window-row]') ?? [])
  }
  function measure(el: HTMLElement) {
    const row = rows.value[Number(el.dataset.windowRow)]
    if (!row || String(row.id) !== el.dataset.windowId) return
    const height = el.getBoundingClientRect().height
    if (height <= 0) return
    const style = getComputedStyle(el)
    const margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)
    heights.set(row.messages[0], { width: extent.value.width, height: height + margins })
  }
  watch(layout, value => {
    observer?.disconnect()
    if (!value.active || typeof ResizeObserver === 'undefined') return
    observer ??= new ResizeObserver(entries => {
      for (const entry of entries) measure(entry.target as HTMLElement)
    })
    for (const el of nodes()) observer.observe(el)
  }, { flush: 'post' })
  onBeforeUnmount(() => observer?.disconnect())

  function reveal(id?: string) { pivot.value = id }
  function onScroll() {
    const el = container.value
    const { active, start, end } = layout.value
    if (!el || !active) return
    const elements = nodes()
    const top = el.getBoundingClientRect().top
    const visible = elements.find(node => node.getBoundingClientRect().bottom > top)
    const oldTop = visible?.getBoundingClientRect().top
    // Scrollbar dragging and Home/End can land entirely in a spacer.
    if (!elements.length) return
    const skipped = !visible || oldTop! >= top + el.clientHeight
    const atStart = skipped && visible && el.scrollTop < 60
    let index: number
    let inside = 0
    if (skipped) {
      // Walk the actual spacer from its mounted edge. The visible window may
      // contain a single reply taller than the entire rest of the history.
      if (atStart) {
        index = 0
      } else if (visible) {
        if (!start) return
        index = start
        inside = top - oldTop! + (parseFloat(getComputedStyle(visible).marginTop) || 0)
        do { inside += size(rows.value[--index]) } while (inside < 0 && index > 0)
      } else {
        if (end === rows.value.length) return
        const last = elements[elements.length - 1]
        inside = top - last.getBoundingClientRect().bottom -
          (parseFloat(getComputedStyle(last).marginBottom) || 0) - extent.value.gap
        index = end
        while (index < rows.value.length - 1 && inside >= size(rows.value[index])) {
          inside -= size(rows.value[index++])
        }
      }
    } else {
      index = Number(visible!.dataset.windowRow)
      if ((!start || index >= start + 4) && (end === rows.value.length || index < end - 9)) return
    }
    const row = rows.value[index]
    if (!row) return
    for (const node of elements) measure(node)
    const key = context.value
    const offset = el.scrollTop
    const atBottom = offset + el.clientHeight >= el.scrollHeight - 1
    const id = String(row.messages[0].id)
    if (pivot.value === id && !skipped) return
    reveal(id)
    void nextTick(() => {
      if (container.value !== el || context.value !== key || pivot.value !== id) return
      const target = nodes().find(node => node.dataset.windowId === String(row.id))
      if (!target) return
      const rect = target.getBoundingClientRect()
      if (!skipped) {
        if (Math.abs(el.scrollTop - offset) <= 1) el.scrollTop += rect.top - oldTop!
      } else if (atStart) {
        // The first message is below banners and padding. Aligning it with
        // the viewport would leave the top pagination zone before it ran.
        el.scrollTop = offset
      } else if (atBottom) el.scrollTop = el.scrollHeight
      else {
        // An estimated row may turn out much shorter. Clamp its internal
        // offset so the new viewport cannot land back in the next spacer.
        el.scrollTop += rect.top - top + Math.min(Math.max(0, inside), Math.max(0, rect.height - el.clientHeight))
      }
    })
    return true
  }
  return { layout, resize, reveal, onScroll }
}
