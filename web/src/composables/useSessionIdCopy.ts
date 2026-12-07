import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

export function useSessionIdCopy(context: Readonly<Ref<string>>, onFailure?: () => void) {
  const copiedId = ref('')
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0

  function reset() {
    generation++
    clearTimeout(timer)
    copiedId.value = ''
  }

  async function copyId(id: string) {
    const request = ++generation
    try {
      await navigator.clipboard.writeText(id)
      if (request !== generation) return
      copiedId.value = id
      clearTimeout(timer)
      timer = setTimeout(() => { copiedId.value = '' }, 2000)
    } catch {
      if (request !== generation) return
      reset()
      onFailure?.()
    }
  }

  watch(context, reset)
  onBeforeUnmount(reset)
  return { copiedId, copyId }
}
