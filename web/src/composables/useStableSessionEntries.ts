import { nextTick, onScopeDispose, ref, shallowRef, watch, watchEffect } from 'vue'

type Row = Record<string, any>
interface SessionListOptions {
  scope: () => string
  viewKey: () => string
  enabled: () => boolean
  fresh: () => boolean
  sessions: () => readonly Row[]
  entries: () => readonly Row[]
  matches: (session: Row) => boolean
}

const inProgress = new Set(['running', 'busy', 'waiting', 'retry', 'waiting_approval', 'waiting_question'])
export function isInProgressStatus(status: unknown): boolean {
  return typeof status === 'string' && inProgress.has(status)
}

// The tab remembers only relative order. Titles, statuses and access always come from the current view.
let rememberedScope = ''
let rememberedOrder: string[] = []

function entryKey(row: Row): string {
  return row.kind === 'session'
    ? 'session/' + row.session_id
    : JSON.stringify([row.kind, row.daemonId ?? '', row.id])
}

function sessionAt(target: EventTarget | null): string {
  return target instanceof Element ? target.closest<HTMLElement>('[data-session-row]')?.dataset.sessionRow || '' : ''
}

function activity(row: Row): number {
  return new Date(row.last_activity_at || row.started_at || row.created_at || 0).getTime() || 0
}

function scrollAnchor(list: HTMLElement | null, previous: Row[], next: Row[]) {
  if (!list?.isConnected) return
  let container: HTMLElement | null = list
  while (container && !(container.scrollTop > 0 && container.scrollHeight > container.clientHeight)) container = container.parentElement
  if (!container) return
  const top = container === document.scrollingElement ? 0 : container.getBoundingClientRect().top
  // Anchor a surviving row in its original section. Following a finished
  // session back to a distant project would pull the viewport along with it.
  const placement = new Map(next.filter(row => row.kind === 'session').map(row => [row.session_id, !!row.__inProgress]))
  const stable = new Set(previous.filter(row => row.kind === 'session' && placement.get(row.session_id) === !!row.__inProgress).map(row => row.session_id))
  const anchor = Array.from(list.querySelectorAll<HTMLElement>('[data-session-row]')).find(el =>
    stable.has(el.dataset.sessionRow) && el.getBoundingClientRect().bottom > top)
  if (!anchor) return
  const before = anchor.getBoundingClientRect().top
  const scroller = container
  void nextTick(() => {
    if (anchor.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - before
  })
}

export function useStableSessionEntries(options: SessionListOptions) {
  const entries = shallowRef<Row[]>([])
  const hover = ref(''), pressed = ref(''), focus = ref(''), menu = ref('')
  let list: HTMLElement | null = null
  let previous: Row[] = []
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  let downTarget = ''

  function releaseInteraction() {
    hover.value = pressed.value = focus.value = menu.value = downTarget = ''
    clearTimeout(releaseTimer)
  }
  watch([options.scope, options.viewKey, options.enabled], () => {
    releaseInteraction()
    previous = []
  }, { flush: 'sync' })

  watchEffect(() => {
    const scope = options.scope()
    if (scope !== rememberedScope) {
      rememberedScope = scope
      rememberedOrder = []
    }
    const ordinary = options.entries()
    if (!options.enabled()) {
      previous = entries.value = [...ordinary]
      return
    }
    const live = new Map<string, Row>()
    for (const row of options.sessions()) {
      if (row.session_id && !row.archived_at && !row.is_subagent && !row.session_id.startsWith('pending-')) live.set(row.session_id, row)
    }
    const oldOrder = new Set(rememberedOrder)
    const candidates = new Set<string>()
    const fresh = options.fresh()
    for (const [id, row] of live) {
      const status = row.statusEffective || row.status
      const unknown = !fresh || status === 'disconnected'
      if (unknown ? oldOrder.has(id) : isInProgressStatus(status)) candidates.add(id)
    }
    const order = rememberedOrder.filter(id => candidates.has(id))
    const newIds = [...candidates].filter(id => !oldOrder.has(id))
    if (newIds.length) {
      const visible = new Map<string, number>()
      for (const row of ordinary) if (row.kind === 'session') visible.set(row.session_id, visible.size)
      newIds.sort((a, b) => (visible.get(a) ?? Number.MAX_SAFE_INTEGER) - (visible.get(b) ?? Number.MAX_SAFE_INTEGER)
        || activity(live.get(b)!) - activity(live.get(a)!) || a.localeCompare(b))
      order.push(...newIds)
    }
    if (fresh && scope) rememberedOrder = order

    const ordinaryById = new Map(ordinary.filter(row => row.kind === 'session').map(row => [row.session_id, row]))
    const active = order.map(id => live.get(id)!).filter(options.matches)
    const activeIds = new Set(active.map(row => row.session_id))
    let next: Row[] = []
    if (active.length) {
      next.push({ kind: 'inProgress', id: 'in-progress', count: active.length })
      for (const row of active) {
        next.push({ ...ordinaryById.get(row.session_id), ...row, kind: 'session', __inProgress: true, nested: false, hostEnd: false })
      }
    }
    next.push(...ordinary.filter(row => row.kind !== 'session' || !activeIds.has(row.session_id)))

    const protectedIds = new Set([hover.value, pressed.value, focus.value, menu.value].filter(Boolean))
    if (protectedIds.size) {
      const protectedIndex = previous.reduce((last, row, i) => protectedIds.has(row.session_id) ? i : last, -1)
      const prefix = previous.slice(0, protectedIndex + 1)
      if (prefix.some((row, i) => !next[i] || entryKey(next[i]) !== entryKey(row))) {
        const current = new Map(next.map(row => [entryKey(row), row]))
        // Hold the prefix under the pointer. Status and access still update while the rows stay put.
        const held: Row[] = []
        for (const old of prefix) {
          const updated = current.get(entryKey(old))
          if (old.kind === 'session') {
            const row = live.get(old.session_id)
            if (row && options.matches(row)) held.push({ ...old, ...updated, ...row, kind: 'session', __inProgress: old.__inProgress, nested: old.nested, hostEnd: old.hostEnd })
          } else if (updated || old.kind === 'inProgress') {
            held.push(updated ?? { ...old, count: active.length })
          }
        }
        const heldKeys = new Set(held.map(entryKey))
        next = [...held, ...next.filter(row => !heldKeys.has(entryKey(row)))]
      }
    }
    if (previous.length && (previous.length !== next.length || previous.some((row, i) => entryKey(row) !== entryKey(next[i])))) scrollAnchor(list, previous, next)
    previous = entries.value = next
  })

  function pointerUp(event: PointerEvent) {
    if (!downTarget) return
    clearTimeout(releaseTimer)
    // Touch browsers can dispatch the compatibility click after pointerup.
    // Keep the pressed row in place until that click, or release a cancelled tap.
    releaseTimer = setTimeout(pointerCancel, event.pointerType === 'touch' ? 500 : 0)
  }
  function pointerCancel() {
    clearTimeout(releaseTimer)
    pressed.value = downTarget = ''
  }
  function rememberList(event: Event) { list = event.currentTarget as HTMLElement }
  function relatedSession(event: PointerEvent | FocusEvent) {
    return event.relatedTarget instanceof Node && list?.contains(event.relatedTarget) ? sessionAt(event.relatedTarget) : ''
  }
  const interaction = {
    scroll: rememberList,
    pointerover(event: PointerEvent) {
      rememberList(event)
      if (event.pointerType !== 'touch') hover.value = sessionAt(event.target)
    },
    pointerout(event: PointerEvent) {
      if (event.pointerType !== 'touch') hover.value = relatedSession(event)
    },
    pointerdown(event: PointerEvent) {
      rememberList(event)
      clearTimeout(releaseTimer)
      focus.value = ''
      pressed.value = downTarget = sessionAt(event.target)
    },
    focusin(event: FocusEvent) {
      rememberList(event)
      if (!downTarget) focus.value = sessionAt(event.target)
    },
    focusout(event: FocusEvent) { focus.value = relatedSession(event) },
    keydownCapture(event: KeyboardEvent) { focus.value = sessionAt(event.target) },
    clickCapture(event: MouseEvent) {
      if (downTarget && sessionAt(event.target) !== downTarget) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      pointerCancel()
    },
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerup', pointerUp)
    window.addEventListener('pointercancel', pointerCancel)
    onScopeDispose(() => {
      window.removeEventListener('pointerup', pointerUp)
      window.removeEventListener('pointercancel', pointerCancel)
      clearTimeout(releaseTimer)
    })
  }
  return { entries, interaction, releaseInteraction, holdMenu: (id: string | null) => { menu.value = id || '' } }
}
