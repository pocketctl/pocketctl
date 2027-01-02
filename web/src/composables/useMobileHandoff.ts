import { computed, inject, nextTick, ref, watch } from 'vue'
import { pilotKey } from './usePilot'
import { copy, handoffKey, handoffStatus, personalHandoffRow } from '../services/sessionHandoff'
import { useLocale } from './useLocale'

type Row = {
  session_id: string; daemon_id: string; row?: string; id?: string | number
  revision?: string | number; cwd?: string; archived_at?: unknown; __pendingDelete?: boolean
  __cached?: boolean; is_subagent?: boolean; team_binding?: unknown; managed_by_team?: boolean
}

// Keep the originating row after dismissing the sheet. A refreshed list or
// route must never retarget an open preview to the newly selected session.
export function useMobileHandoff(resolve: (id: string) => Row | undefined) {
  const client = inject(handoffKey, null)
  const pilot=inject(pilotKey,null)
  const { locale } = useLocale()
  const title = computed(() => copy[locale.value].title)
  const active = ref('')
  function identity(row?: Row) {
    if (!client?.scope || !row || !personalHandoffRow(row)) return ''
    const current = resolve(row.session_id)
    if (!current || current.session_id !== row.session_id || current.daemon_id !== row.daemon_id ||
        !personalHandoffRow(current) || !['enabled','history'].includes(handoffStatus(pilot,client,current))) return ''
    const key = (r: Row) => JSON.stringify([client.scope,r.daemon_id,r.session_id,r.row ?? r.id,r.cwd,r.revision])
    return key(current) === key(row) ? key(current) : ''
  }
  const current = computed(() => active.value ? resolve(active.value) : undefined)
  const origin = computed(() => current.value && identity(current.value)
    ? { daemon_id: current.value.daemon_id, session_id: current.value.session_id } : null)
  let trigger: HTMLElement | null = null
  function close() {
    active.value = ''
    const target = trigger
    trigger = null
    void nextTick(() => target?.focus({preventScroll:true}))
  }
  watch(() => identity(current.value), (key, previous) => {
    if (previous && key !== previous) close()
  }, {flush:'sync'})
  function open(row: Row, dismiss: () => void, button?: HTMLElement | null) {
    if (active.value || !identity(row) || document.querySelector('dialog[open]')) return
    trigger = button ?? null
    active.value = row.session_id
    dismiss()
  }
  const notice=(row?:Row)=>row && personalHandoffRow(row) && pilot
    ? copy[locale.value].access[handoffStatus(pilot,client,row)] : ''
  return { client, title, notice, origin, eligible: (row?: Row) => !!identity(row), open, close }
}
