import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { useRoute } from 'vue-router'
import { useLocale } from '../composables/useLocale'
import type { AttentionInboxScope } from '../types/attentionInbox'
import type { AttentionInboxStore, AttentionLifecycleFilter } from '../composables/useAttentionInbox'
import { locate, sameTarget } from './target'

export function useInboxTarget(
  store: AttentionInboxStore,
  scope: Ref<AttentionInboxScope>,
  actor: () => number | undefined,
  selected: Ref<string>,
  lifecycle: Ref<AttentionLifecycleFilter>,
  reset: () => void,
) {
  const route = useRoute()
  const { locale } = useLocale()
  const linked = computed(() => route.query.item_id !== undefined || route.query.board === 'list')
  const status = ref<'loading' | 'missing' | ''>('')
  const message = computed(() =>
    !status.value
      ? ''
      : status.value === 'loading'
        ? locale.value === 'zh'
          ? '正在核对原待办…'
          : 'Checking original item…'
        : locale.value === 'zh'
          ? '当前无法定位原待办，请从列表核对。'
          : 'Original item unavailable. Check the list.',
  )
  let generation = 0
  let expiry: number | undefined
  let pinned = ''
  function clear() {
    generation++
    window.clearTimeout(expiry)
    pinned = ''
    selected.value = ''
    status.value = ''
  }
  const current = () =>
    typeof route.query.item_id === 'string' ? store.itemById(route.query.item_id) : undefined
  function valid() {
    return store.isAvailable.value && !store.errorMessage.value && sameTarget(route.query, current(), actor())
  }
  watch(
    [() => route.fullPath, actor],
    async (_, previous) => {
      if (!linked.value) {
        if (previous && pinned) clear()
        return
      }
      clear()
      reset()
      const token = generation
      const q = route.query
      if (q.item_id === undefined) {
        await store.refresh(scope.value)
        return
      }
      status.value = 'loading'
      try {
        if (
          !actor() ||
          q.owner !== String(actor()) ||
          typeof q.item_id !== 'string' ||
          typeof q.row !== 'string' ||
          scope.value.type !== 'daemon'
        ) {
          if (actor()) await store.refresh(scope.value)
          return
        }
        const here = scope.value
        await store.refresh(here)
        for (
          let n = 0;
          n < 2 && generation === token && !current() && store.hasMore(here) && !store.errorMessage.value;
          n++
        )
          await store.loadMore(here)
        const item = current()
        if (token !== generation || !item || !valid()) return
        const verified = await locate(item, actor()!, q.row)
        if (!verified || token !== generation || !valid() || current()?.state !== item.state) return
        lifecycle.value = item.state === 'snoozed' ? 'snoozed' : 'active'
        if (!store.itemsFor(here, lifecycle.value).some((x) => x.item_id === item.item_id)) return
        pinned = 'item:' + item.item_id
        selected.value = pinned
        status.value = ''
        if (item.expires_at)
          expiry = window.setTimeout(
            () => {
              if (token === generation && selected.value === pinned) {
                clear()
                status.value = 'missing'
              }
            },
            Math.min(2147483647, Math.max(0, Date.parse(item.expires_at) - Date.now())),
          )
      } catch {
        /* Do not redirect on a failed authority check. */
      } finally {
        if (generation === token && status.value === 'loading') status.value = 'missing'
      }
    },
    { immediate: true, flush: 'sync' },
  )
  watch(
    () => [current(), valid(), selected.value],
    () => {
      if (!pinned && selected.value && status.value === 'loading') {
        generation++
        status.value = ''
      }
      if (pinned && selected.value !== pinned) {
        pinned = ''
        window.clearTimeout(expiry)
      }
      if (pinned && !valid()) {
        clear()
        status.value = 'missing'
      }
    },
    { flush: 'sync' },
  )
  // R1 can retain a cached item when the list revision did not advance.
  // Check the authoritative event and live turn again after each refresh.
  watch(
    store.isLoading,
    async (loading) => {
      const token = generation,
        target = pinned,
        item = current(),
        row = route.query.row
      if (loading || !target || !item || typeof row !== 'string') return
      const hit = await locate(item, actor()!, row).catch(() => undefined)
      if (token === generation && target === pinned && (!hit || !valid())) {
        clear()
        status.value = 'missing'
      }
    },
    { flush: 'sync' },
  )
  onBeforeUnmount(clear)
  return { linked, message }
}
