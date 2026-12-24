import { computed, onUnmounted, provide, ref, shallowRef, watch, type Ref } from 'vue'
import { codexFilesKey, filePath, pathHash, type SessionFile } from '../utils/codexFiles'
import { authenticatedFetch } from '../services/sessionDocuments'
import { useAuth } from './useAuth'

export function useCodexFiles(
  sid: Readonly<Ref<string>>,
  codex: Readonly<Ref<boolean>>,
  active: Readonly<Ref<boolean>>,
  refreshDelay: () => number = () => 0,
) {
  const files = shallowRef<SessionFile[]>([])
  const selected = shallowRef<SessionFile>()
  const hashes = ref(new Map<string, string>())
  const lookup = computed(() => {
    // A conflicting alias must never silently select another worktree.
    const map = new Map<string, SessionFile | undefined>()
    for (const f of files.value) {
      for (const h of new Set(f.pathHashes)) {
        map.set(h, map.has(h) ? undefined : f)
      }
    }
    return map
  })
  const { accessToken, user } = useAuth()
  const base = () => '/api/v1/sessions/' + encodeURIComponent(sid.value) + '/files'
  let epoch = 0,
    request = 0,
    opener: HTMLElement | undefined,
    timer: number | undefined
  let controller = new AbortController()
  function close() {
    selected.value = undefined
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    opener = undefined
  }
  function reset() {
    epoch++
    request++
    controller.abort()
    controller = new AbortController()
    clearTimeout(timer)
    files.value = []
    hashes.value.clear()
    close()
  }
  async function refresh() {
    if (!active.value || !user.value?.id || !accessToken.value || !sid.value) return
    const n = ++request
    try {
      const res = await authenticatedFetch(base() + '/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      })
      if (!res.ok) throw Error()
      const data = await res.json()
      if (n !== request) return
      const list: SessionFile[] = data.files.filter(
        (f: SessionFile) =>
          /^[a-f0-9]{64}$/.test(f.fileId) &&
          Array.isArray(f.pathHashes) &&
          (f.state !== 'ready' || f.previewUrl === base() + '/' + f.fileId + '/preview'),
      )
      if (
        selected.value &&
        !list.some(
          (f) =>
            f.fileId === selected.value?.fileId &&
            f.revision === selected.value.revision &&
            f.canRetry === selected.value.canRetry,
        )
      )
        close()
      if (JSON.stringify(list) !== JSON.stringify(files.value)) files.value = list
    } catch {
      if (n === request) {
        files.value = []
        close()
      }
    }
  }
  function changed(id?: string) {
    if (id) {
      request++
      if (selected.value?.fileId === id) close()
      files.value = files.value.filter((f) => f.fileId !== id)
    }
    clearTimeout(timer)
    timer = window.setTimeout(refresh, 120)
  }
  function resolve(path: string) {
    if (!files.value.length || !crypto.subtle) return
    const hash = hashes.value.get(path)
    if (hash === undefined && hashes.value.size < 4096) {
      const current = epoch
      hashes.value.set(path, '')
      void pathHash(sid.value, path)
        .then((value) => {
          if (epoch === current) hashes.value.set(path, value)
        })
        .catch(() => {})
    }
    return hash ? lookup.value.get(hash) : undefined
  }
  function open(id: string, el: HTMLElement) {
    const file = files.value.find((f) => f.fileId === id)
    if (
      !active.value ||
      !user.value?.id ||
      !accessToken.value ||
      !file ||
      !['ready', 'failed'].includes(file.state)
    )
      return
    opener = el
    selected.value = file
  }
  provide(codexFilesKey, { enabled: () => codex.value, resolve, open })
  function missing(turnId: string | undefined, text: string) {
    if (!turnId || !files.value.length) return []
    const found = new Set<string>()
    for (const m of text.matchAll(/!?\[[^\]\n]*\]\(\s*<?([^\n)>]+)>?\s*\)/g)) {
      const p = filePath(m[1])
      if (p) found.add(resolve(p)?.fileId ?? '')
    }
    return files.value.filter((f) => f.turnId === turnId && !found.has(f.fileId)).reverse()
  }
  async function retry(f: SessionFile) {
    if (!active.value || !user.value?.id || !accessToken.value || selected.value !== f || f.canRetry === false)
      return false
    const result = await authenticatedFetch(base() + '/' + f.fileId + '/retry', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ generation: f.generation }),
    }).catch(() => null)
    if (!result?.ok) return false
    if (selected.value === f) {
      close()
      changed()
    }
    return true
  }
  watch(
    [sid, active, () => user.value?.id, () => !!accessToken.value],
    () => {
      reset()
      const delay = refreshDelay()
      if (delay) timer = window.setTimeout(refresh, delay)
      else void refresh()
    },
    { immediate: true, flush: 'sync' },
  )
  const visibility = () => {
    if (!document.hidden) void refresh()
  }
  document.addEventListener('visibilitychange', visibility)
  const poll = window.setInterval(() => {
    if (
      !document.hidden &&
      (selected.value ||
        files.value.some(
          (f) =>
            f.state === 'uploading' ||
            (f.reason === 'daily_limit' &&
              !f.canRetry &&
              new Date().getUTCHours() === 16 &&
              new Date().getUTCMinutes() === 0),
        ))
    )
      void refresh()
  }, 10000)
  onUnmounted(() => {
    reset()
    window.clearInterval(poll)
    document.removeEventListener('visibilitychange', visibility)
  })
  return { selected, close, open, refresh, changed, reset, retry, missing }
}
