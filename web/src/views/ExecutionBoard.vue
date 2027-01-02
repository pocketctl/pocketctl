<script setup lang="ts">
import { computed, ref, shallowRef, watch, onMounted, onBeforeUnmount, onActivated, onDeactivated } from 'vue'
import { useRouter } from 'vue-router'
import { useLocale } from '../composables/useLocale'
import { tokenValue } from '../board/meter'
import RepositoryEvidence from '../board/RepositoryEvidence.vue'
import ActionSelect from '../components/ActionSelect.vue'
import { copy } from '../board/copy'
import { rows, stats, type Item, type Row, type Snapshot } from '../board/model'
import type { BoardSource } from '../board/source'

const props = defineProps<{ source?: BoardSource; identity?: string }>()
const { locale } = useLocale(),
  router = useRouter()
const t = (key: string) => copy(locale.value, key)
const data = shallowRef<Snapshot>(),
  phase = ref('loading'),
  notice = ref(''),
  expanded = ref(''),
  team = ref(''),
  member = ref('')
const days = ref<1 | 7 | 30>(7)
const filters = ref({ people: '', host: '', agent: '', status: '' })
const fields = ['people', 'host', 'agent', 'status'] as const
const list = computed(() => (data.value ? rows(data.value) : []))
const groups = computed(() => stats(list.value, team.value, days.value))
const name = (id: string) =>
  data.value?.names.get(id) || (['shared', 'me'].includes(id) ? t(id) : '#' + JSON.parse(id)[1])
const options = computed(() => {
  const r = list.value
  return {
    people: new Map(r.flatMap((x) => x.people.map((p) => [p, name(p)] as const))),
    host: new Map(r.flatMap((x) => x.sites.map((s) => [s.host, s.label] as const))),
    agent: new Map(r.flatMap((x) => x.sites.map((s) => [s.agent, s.agent] as const))),
    status: new Map<string, string>([...r.map((x) => [x.status, t(x.status)] as const), ['waiting', t('waiting')] as const]),
  }
})
const visible = computed(() => {
  if (team.value) return groups.value.find((g) => g.person === member.value)?.tasks || []
  const f = filters.value
  return list.value.filter(
    (r) =>
      (!f.people || r.people.includes(f.people)) &&
      ((!f.host && !f.agent) ||
        r.sites.some((s) => (!f.host || s.host === f.host) && (!f.agent || s.agent === f.agent))) &&
      (!f.status || (f.status === 'waiting' ? r.waiting : r.status === f.status)),
  )
})
const reviewTargets = computed(() => new Set(list.value.flatMap(r =>
  (r.links ?? []).filter(l => l.mode === 'review' && l.phase === 'accepted').map(l =>
    JSON.stringify([l.target.daemon_id,l.target.session_id,l.target.row])))))
function reset() {
  filters.value = { people: '', host: '', agent: '', status: '' }
  member.value = ''
  expanded.value = ''
}
watch([team, days], reset)
let epoch = 0,
  timer: number | undefined,
  live = false
function clear() {
  epoch++
  data.value = undefined
  phase.value = 'loading'
  window.clearTimeout(timer)
}
async function refresh() {
  clear()
  if (!live || document.hidden) return
  if (navigator.onLine === false) {
    offline()
    return
  }
  const id = epoch
  if (!props.source || !props.identity) {
    phase.value = 'denied'
    return
  }
  try {
    const value = await props.source.read(expanded.value)
    if (id !== epoch) return
    data.value = value
    if (!value.stats.includes(team.value)) team.value = ''
    for (const f of fields) if (!options.value[f].has(filters.value[f])) filters.value[f] = ''
    phase.value = ''
  } catch (e) {
    if (id !== epoch) return
    const error = e as { status?: number; code?: string } | null
    if (error?.status === 403 && error.code === 'board_scope') phase.value = 'scopeDenied'
    else if (error?.status === 401 || error?.status === 403) phase.value = 'denied'
    else phase.value = 'error'
  } finally {
    if (id === epoch) timer = window.setTimeout(refresh, Math.min(30000, Math.max(0, (data.value?.restrictedUntil ?? Infinity) - Date.now())))
  }
}
function offline() {
  clear()
  phase.value = 'offline'
}
function start() {
  if (!live) {
    live = true
    void refresh()
  }
}
function stop() {
  live = false
  clear()
}
onMounted(() => {
  start()
  window.addEventListener('focus', refresh)
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('offline', offline)
  window.addEventListener('online', refresh)
})
onActivated(start)
onDeactivated(stop)
onBeforeUnmount(() => {
  stop()
  window.removeEventListener('focus', refresh)
  document.removeEventListener('visibilitychange', refresh)
  window.removeEventListener('offline', offline)
  window.removeEventListener('online', refresh)
})
watch(
  () => [props.identity, props.source],
  () => {
    reset()
    team.value = ''
    void refresh()
  },
  { flush: 'sync' },
)
function toggle(r:Row){
 expanded.value=expanded.value===r.id?'':r.id
 if(expanded.value&&!r.team&&!r.meter)void refresh()
}
async function openLinked(id:string,host:string,row:string){
 const target=list.value.find(r=>!r.team&&r.boardRow===row&&r.sites[0]?.host===host&&r.sessions[0]?.id===id)
 if(target)await open(target,id)
}
async function open(r: Row, id: string, item?: Item, inbox = false) {
  const token = epoch,
    src = props.source
  try {
    if (
      src &&
      (await src.session(id, r.team, r.sites[0]?.host,r.boardRow)) &&
      token === epoch
    ) {
      const path = r.team
        ? '/team/' + encodeURIComponent(r.team) + '/session/' + encodeURIComponent(id)
        : '/session/' + encodeURIComponent(id)
      if(!item)await router.push(r.boardRow?{path,query:{row:r.boardRow,daemon_id:r.sites[0].host}}:path)
      else {
        const target=await src.verify(item)
        if(token!==epoch)return
        if(!target)throw new Error()
        if(target==='list')await router.push({path:'/inbox',query:{daemon_id:item.daemon.id,board:'list'}})
        else if(inbox)await router.push({path:'/inbox',query:target})
        else {
          const {row,daemon_id,event_id,turn_id,request_id}=target
          await router.push({path,query:{row,daemon_id,event_id,turn_id,request_id}})
        }
      }
      return
    }
  } catch {}
  if (token === epoch) {
    notice.value = 'expired'
    await refresh()
  }
}
function date(v?: string | null) {
  return v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString(locale.value) : t('unknown')
}
function duration(v?: number) {
  return v === undefined ? t('unknown') : v / 1000 + ' s'
}
function measures(v: { ms?: number; tokens?: bigint; tools?: number; calls?: number; meter?: unknown }) {
  return [
    t('time') + ' ' + duration(v.ms),
    'Token ' + (v.tokens?.toLocaleString() ?? t('unknown')),
    t('calls') + ' ' + (v.calls || t('unknown')),
    t(v.meter ? 'toolStarts' : 'tools') + ' ' + (v.tools ?? t('unknown')),
  ]
}
</script>
<template>
  <main class="board design-surface">
    <header>
      <h1>{{ t('title') }}</h1>
      <button
        class="btn"
        @click="notice = ''; refresh()"
      >
        ↻ {{ t('refresh') }}
      </button>
    </header>
    <p v-if="notice" role="alert">{{ t(notice) }}</p>
    <p v-if="phase" role="status">{{ t(phase) }}</p>
    <template v-if="data">
      <nav>
        <button :class="{ on: !team }" @click="team = ''">{{ t(data?.restrictedUntil ? 'visibleWork' : 'all') }} · {{ list.length }}</button>
        <button v-for="id in data.stats" :key="id" :class="{ on: team === id }" @click="team = id">
          {{ t('stats') }} · {{ id }}
        </button>
        <span class="warn">{{ t('attention') }} · {{ data?.restrictedUntil ? t('unknown') : list.filter((r) => r.waiting).length }}</span>
      </nav>
      <div v-if="!team" class="filters">
        <ActionSelect v-for="f in fields" :key="f"
          ><select v-model="filters[f]" :aria-label="t(f)">
            <option value="">{{ t(f) }}</option>
            <option v-for="[id, label] in options[f]" :key="id" :value="id">{{ label }}</option>
          </select></ActionSelect
        >
        <button @click="reset">{{ t('reset') }}</button>
      </div>
      <template v-else>
        <nav>
          <button v-for="n in [1, 7, 30] as const" :key="n" :class="{ on: days === n }" @click="days = n">
            {{ t(n === 1 ? 'today' : n === 7 ? 'week' : 'month') }}
          </button>
        </nav>
        <p>{{ t('basis') }}</p>
        <button
          v-for="g in groups"
          :key="g.person"
          class="group"
          :class="{ on: member === g.person }"
          @click="member = g.person; expanded = g.tasks[0]?.id || ''"
        >
          <b>{{ name(g.person) }} ›</b
          ><span
            >{{ t('tasks') }} {{ g.tasks.length }} · {{ t('done') }} {{ g.done }} · {{ t('exceptions') }}
            {{ g.exceptions ?? t('unknown') }}</span
          ><span v-for="v in measures(g)" :key="v">{{ v }}</span>
          <span>{{ t('windowMs') }} {{ duration(g.windowMs) }}</span>
        </button>
      </template>
      <p class="note">
        <strong>{{ t('partial') }}</strong> {{ data.gaps.map(t).join(' · ') }} {{ t('limits') }}
        {{ t('coverage') }}
      </p>
      <p v-if="!list.length">{{ t('empty') }}</p>
      <p v-else-if="team ? !groups.length : !visible.length">{{ t('none') }}</p>
      <section v-for="row in visible" :key="row.id">
        <button
          class="summary"
          :aria-expanded="expanded === row.id"
          @click="toggle(row)"
        >
          <span
            ><b>{{ row.title }}</b
            ><small
              >{{ row.team || t('personal') }} ·
              {{ row.people.map(name).join(', ') || t('unassigned') }}</small
            ></span
          >
          <span
            >{{ row.sites.map((s) => s.label + ' / ' + s.agent).join(' · ') || t('unknown')
            }}<small>{{ t('sessions') }} × {{ row.sessions.length }}</small></span
          >
          <span
            ><strong :class="{ warn: ['failed', 'verify'].includes(row.status) }">{{ t(row.status) }}</strong>
            <strong v-if="row.waiting" class="warn">{{ t('waiting') }}</strong><small
              >{{ t('acceptance') }} ·
              {{
                t(
                  row.attempts?.some((a) => a.latest_decision === 'changes_requested')
                    ? 'changes_requested'
                    : row.attempts?.some((a) => a.state === 'awaiting_review')
                      ? 'stepReview'
                      : row.attempts?.some((a) => a.latest_decision === 'accepted')
                        ? 'stepAccepted'
                        : 'missing',
                )
              }}</small
            ></span
          >
          <span
            >{{ t('recent') }} · {{ t(row.action) }}<small>{{ date(row.updated) }}</small>
            <small v-if="row.meter || row.team || data.restrictedUntil">{{ t('span') }} {{ duration(row.span) }} · Token {{row.tokens?.toLocaleString() ?? t('unknown')}}</small>
            <strong v-if="row.evidence.some(e=>e.observation?.platform==='failed')" class="warn">{{t('pipelineFailed')}}</strong></span
          >
          <span>{{ expanded === row.id ? '−' : '＋' }}</span>
        </button>
        <div v-if="expanded === row.id" class="detail">
          <div class="metrics">
            <span
              v-for="v in measures({ ...row, calls: row.calls.length, tools: row.meter?.tools ?? (row.tools.length || undefined) })"
              :key="v"
              >{{ v }}</span
            >
          </div>
          <div class="metrics">
            <span>{{t('span')}} {{duration(row.span)}}</span>
            <span v-if="!row.team">{{t('waitTime')}} {{duration(row.wait)}}</span>
            <span>{{t('cost')}} {{t('unknown')}}</span>
          </div>
          <template v-if="row.meter">
            <p>{{t('observed')}} · {{t('turnCount')}} {{row.meter.turns.length || t('unknown')}} · {{t('samples')}} {{row.meter.samples ?? t('unknown')}}</p>
            <div v-if="row.meter.tool_outcomes" class="metrics">
              <span>{{t('toolSuccess')}} {{row.meter.tool_outcomes.success}}</span>
              <span>{{t('toolFailure')}} {{row.meter.tool_outcomes.failure}}</span>
              <span>{{t('toolUnknown')}} {{row.meter.tool_outcomes.unknown}}</span>
            </div>
            <p v-if="row.meter.turns.some(turn=>!turn.start || !turn.end)" class="warn">{{t('incompleteTime')}}</p>
            <p v-if="row.wait===undefined">{{t('noWaitingProof')}}</p>
            <p v-if="row.meter.truncated && !row.meter.limits" class="warn">{{t('truncated')}}</p>
            <p v-if="row.meter.limits?.turns" class="warn">{{t('limitedTurns')}}</p>
            <p v-if="row.meter.limits?.tools" class="warn">{{t('limitedTools')}}</p>
            <p v-if="row.meter.limits?.waits" class="warn">{{t('limitedWaits')}}</p>
            <p v-if="row.meter.usage_reason" class="warn">{{t('usage_'+row.meter.usage_reason)}}</p>
            <div class="metrics">
              <span v-for="k in (['input','output','cacheRead','cacheCreate'] as const)" :key="k">{{t(k)}} {{tokenValue(row.meter,k) ?? t('unknown')}} Token</span>
            </div>
            <details v-if="row.meter.tool_refs?.length">
              <summary>{{t('toolEvidence')}}</summary>
              <p>{{t('toolBoundary')}}</p>
              <p v-for="ref in row.meter.tool_refs" :key="ref.event_id">
                {{t('relayEvent')}} {{ref.event_id}} · {{t(ref.outcome==='success'?'toolSuccess':ref.outcome==='failure'?'toolFailure':'toolUnknown')}}
              </p>
            </details>
            <p v-if="reviewTargets.has(JSON.stringify([row.meter.daemon_id,row.meter.session_id,row.meter.row]))">{{ t('reviewTarget') }}</p>
            <details v-for="(turn, index) in row.meter.turns" :key="turn.turn_id" class="turn-evidence" :open="index === 0">
              <summary>{{t(turn.state)}} · {{t('turnUsage')}} {{turn.usage ? tokenValue(turn.usage,'total') : t('unknown')}} Token · {{t('relayEvent')}} {{turn.event_id || t('unknown')}}</summary>
              <p>{{t('logicalTurn')}} {{turn.turn_id}}</p>
              <p>{{date(turn.start)}} → {{date(turn.end)}} · {{t('relayEvent')}} {{turn.event_id || t('unknown')}}</p>
              <p>{{t('nativeTurn')}} {{turn.source_turn_id || t('unknown')}}</p>
              <p>{{t('nativeKey')}} {{turn.native_event_id || t('unknown')}}</p>
              <template v-if="turn.usage">
                <div class="metrics">
                  <span v-for="k in (['input','output','cacheRead','cacheCreate'] as const)" :key="k">{{t(k)}} {{tokenValue(turn.usage,k)}} Token</span>
                </div>
                <p>{{t('samples')}} {{turn.usage.samples}} · {{t('turnBoundary')}}</p>
              </template>
              <p v-else class="warn">{{t('turnGap')}}</p>
              <p>{{turn.source_turn_id ? t('nativeOrigin') : ''}} {{t('businessGap')}}</p>
            </details>
          </template>
          <p v-if="row.links?.length">{{t('separate')}}</p>
          <p v-for="link in row.links" :key="link.request_id" class="review-link" :data-review-request="link.request_id">
            {{t(link.mode==='review'?'review':'handoff')}} · <button :aria-label="[t('sessions'),link.target.session_id,t('delivery'),link.request_id].join(' · ')" @click="openLinked(link.target.session_id,link.target.daemon_id,link.target.row)">{{link.target.session_id}} ↗</button>
            <template v-if="link.create_id"> · {{t('creation')}} {{link.create_id}}</template>
            · {{t('delivery')}} {{link.request_id}} · {{t(link.phase==='accepted'?'received':link.phase)}}
            · {{t('nativeReceipt')}} {{t(link.native_received===true?'received':'unknown')}}
            <template v-if="link.review_scope"> · {{t(link.review_scope)}}</template>
            <strong v-if="link.review_scope==='files'" :class="{warn:link.file_status!=='current'}">
              {{t(link.file_status==='current'?'fileCurrent':link.file_status==='stale'?'fileStale':'fileUnknown')}}
            </strong>
            <strong v-if="link.opinion">{{t(link.opinion==='confirmed'?'reviewRead':link.opinion)}} · {{t('technical')}}</strong>
            <strong v-if="link.mode==='review' && link.snapshot_id && row.evidence.some(e=>e.workspace&&e.workspace.id===link.workspace_id&&e.workspace.snapshot!==link.snapshot_id)" class="warn">{{t('historic')}}</strong>
          </p>
          <p v-if="row.turn">{{ t('turn') }} · {{ date(row.turn) }}</p>
          <div class="links">
            <button v-for="s in row.sessions" :key="s.id" @click="open(row, s.id)">
              {{ t('sessions') }} ↗ {{ s.title }} · {{ s.id }}
            </button>
            <RouterLink
              v-if="row.task"
              :to="{ path: '/teams', query: { team: row.team, tab: 'tasks', task: row.task.id } }"
              >{{ t('taskLink') }} ↗ {{ row.task.id }}</RouterLink
            >
          </div>
          <div v-for="item in row.items" :key="item.item_id" class="links">
            <strong class="warn">{{ t(item.state) }}</strong>
            <button @click="open(row, item.session.id, item)">
              {{ t('request') }} ↗ {{ item.request_id }}
            </button>
            <button @click="open(row, item.session.id, item, true)">
              {{ t('inbox') }} ↗ {{ item.item_id }} · v{{ item.revision }}
            </button>
          </div>
          <h3>
            {{ t('detail') }} · {{ t('attempts') }} {{ row.attempts?.length ?? t('unknown') }}
            <span v-if="row.task"> · {{ t('progress') }} {{ t(row.task.state) }}</span>
          </h3>
          <p v-for="a in row.attempts" :key="a.attempt_id">
            {{ a.step_id }} / {{ a.attempt_id }} · {{ t(a.state) }} · {{ a.call_id || t('unknown') }} ·
            {{ t('acceptance') }} {{ t(a.latest_decision || 'missing') }} ·
            {{ a.latest_submission_id || '—' }}
          </p>
          <p v-for="c in row.calls" :key="c.id">
            {{ c.id }} · {{ c.session }} · {{ c.site || t('unknown') }} ·
            {{ t(c.state === 'accepted' ? 'callAccepted' : c.state) }} · {{ t('start') }}
            {{ date(c.start) }} → {{ t('end') }} {{ date(c.end) }} · {{ duration(c.ms) }}
          </p>
          <p v-if="row.result">{{ t('result') }} · {{ row.result }}</p>
          <h3>{{ t('evidence') }}</h3>
          <p v-for="e in row.tools" :key="e.id">
            {{ t(e.content) }} · {{ e.id }} · {{ e.call_id }} · {{ date(e.created_at) }}
          </p>
          <RepositoryEvidence :entries="row.evidence" :links="row.links"/>
          <details v-for="e in row.evidence.filter(x=>!x.workspace&&!x.observation)" :key="e.source+e.id">
            <summary>{{t(e.source)}} · {{e.summary}}</summary>
            <small>{{e.id}}</small>
          </details>
          <p v-if="!row.evidence.some(e=>e.workspace||e.source==='check')">{{t(row.links?.some(l=>l.review_scope) ? 'noPlatformCheck' : 'noCheck')}}</p>
        </div>
      </section>
    </template>
  </main>
</template>
<style scoped>
details { margin-block: 6px; overflow-wrap: anywhere }
summary { cursor: pointer; padding-block: 12px; font-weight: 600 }
.board {
  max-width: 1280px;
  margin: auto;
  padding: 26px 24px 60px;
  color: var(--fg);
  font-size: 14px;
  overflow-wrap: anywhere;
}
header,
nav,
.filters,
.links,
.metrics,
.group {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}
header {
  justify-content: space-between;
}
h1 {
  font-size: 21px;
  margin: 0;
}
h3 {
  font-size: 14px;
  margin-top: 22px;
}
button,
a {
  cursor: pointer;
  color: var(--accent);
  font: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  padding: 8px;
  border-radius: 8px;
  text-decoration: none;
  overflow-wrap: anywhere;
}
button:hover {
  background: var(--surface-hover);
}
nav button,
.group,
section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  color: var(--fg);
}
nav button {
  border-radius: 24px;
  padding: 9px 16px;
}
.on {
  background: var(--accent-muted);
  color: var(--accent);
}
nav span {
  margin-left: auto;
}
section {
  margin: 10px 0;
  overflow: hidden;
}
.group,
.summary {
  width: 100%;
  padding: 17px;
  line-height: 1.55;
}
.summary {
  display: grid;
  align-items: center;
  grid-template-columns: 1.3fr 1fr 1fr 1fr 20px;
  gap: 14px;
  color: inherit;
}
.summary span {
  min-width: 0;
}
small,
p {
  display: block;
  color: var(--fg-secondary);
  line-height: 1.65;
  margin: 6px 0;
  font-size: 12px;
}
.review-link {
  overflow-wrap: anywhere;
  line-height: 1.65;
}
.review-link strong {
  display: block;
  margin-top: 3px;
}
strong {
  color: var(--accent);
  font-size: 13px;
}
.warn,
.note strong {
  color: var(--warning);
}
.detail {
  border-top: 1px solid var(--border);
  padding: 18px;
  background: var(--bg-secondary);
}
.metrics {
  font-variant-numeric: tabular-nums;
}
.metrics span {
  background: var(--surface);
  border-radius: 6px;
  padding: 8px;
}
.filters :deep(.action-select) {
  max-width: 100%;
  min-width: 0;
}
.filters :deep(.action-select-trigger) {
  width: 100%;
}
@media (max-width: 760px) {
  .board {
    padding: 16px 12px 60px;
  }
  .summary {
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 14px;
    position: relative;
  }
  .summary span:first-child {
    padding-right: 20px;
    grid-column: 1/-1;
  }
  .summary span:nth-child(4) {
    grid-column: 1/-1;
  }
  .summary span:last-child {
    position: absolute;
    right: 12px;
    top: 12px;
  }
  .filters {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .detail {
    padding: 12px;
  }
  nav span {
    margin: 0;
  }
  .links button {
    padding: 8px 0;
  }
  .group {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }
}
</style>
