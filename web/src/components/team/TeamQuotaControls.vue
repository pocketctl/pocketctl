<template>
  <div class="quota-strip">
    <SessionSyncControl ref="sync" team :waiting="waiting.some((c) => c.queue_reason === 'quota_sync')" />
    <button v-if="team" type="button" @click="openAgents">
      {{ t('quota.agents') }} {{ total }} / {{ team.agent_limit ?? t('quota.unlimited') }} ›
    </button>
  </div>
  <slot />
  <div v-if="waiting.length" class="queued" role="status">
    <div v-for="call in waiting" :key="call.id" class="task">
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        stroke="currentColor"
        fill="none"
        stroke-width="1.8"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="M12 5v7l4 2" />
      </svg>
      <div>
        <strong>{{ agentLabel(call.offer_id) }}</strong> <span>{{ t('quota.' + call.queue_reason) }}</span>
      </div>
      <button v-if="call.queue_reason !== 'queued'" @click="inspect(call)">{{ t('sync.manage') }}</button>
      <button v-if="writable && call.can_cancel" class="muted" :disabled="busy" @click="cancel(call)">
        {{ t('quota.cancel') }}
      </button>
    </div>
  </div>
  <div v-if="error && !panel" class="task" role="alert">{{ error }}</div>
  <Teleport to="body">
    <TeamRoleEditor v-if="editor && room" :source="editor.source" :room="room" :create="editor.create" :can-join="!!canJoin" @saved="emit('refresh')" @close="editor=undefined"/>
    <TeamOverlay v-else-if="panel" :title="t('quota.' + panel)" @close="close">
      <p v-if="error" class="notice" role="alert">{{ error }}</p>
      <template v-if="panel === 'agents'">
        <div class="summary">
          {{ team?.name }} <strong>{{ total }} / {{ team?.agent_limit ?? t('quota.unlimited') }}</strong>
        </div>
        <progress v-if="team?.agent_limit" :value="total" :max="team.agent_limit" />
        <p v-if="!remaining" class="notice">{{ t('quota.full') }}</p>
        <div v-for="offer in active" :key="offer.id" class="entry">
          <div>
            <TeamRoleAvatar v-if="offer.role" :avatar="offer.role.avatar" /> <strong>{{ agentLabel(offer.id) }}</strong
            ><small>{{ offer.role ? 'Codex · '+(offer.host_display_name||offer.daemon_id)+' · ':'' }}{{ t('team.availability.' + offer.availability) }}</small>
            <div v-if="rolesEnabled && writable && user===offer.owner_user_id && offer.provider==='codex'" class="role-links">
              <button :disabled="busy" @click="editor={source:offer,create:false}">{{offer.role?t('roles.edit'):t('roles.set')}}</button>
              <button :disabled="busy||!remaining||!offer.managed_callable" @click="editor={source:offer,create:true}">＋ {{t('roles.add')}}</button>
            </div>
          </div>
          <button
            v-if="writable && offer.owner_user_id === user"
            class="danger"
            :disabled="busy"
            @click="remove(offer)"
          >
            {{ t('quota.remove') }}
          </button>
        </div>
      </template>
      <template v-else-if="panel === 'add'">
        <p v-if="team?.agent_limit != null">{{ t('quota.slots', { count: remaining }) }}</p>
        <TeamAgentPicker v-model="selected" :candidates="available" :limit="remaining" :disabled="busy" />
      </template>
      <template v-else-if="usage">
        <div class="summary">
          {{ t('quota.' + panel) }}
          <strong>{{ usage.items.length }}/{{ usage.limit ?? t('quota.unlimited') }}</strong>
        </div>
        <p>{{ t('quota.' + (panel === 'groups' ? 'quota_chats' : 'quota_parallel')) }}</p>
        <div v-for="(item, i) in usage.items" :key="i" class="entry">
          {{ item.provider ? teamProviderLabel(item.provider) : item.title }}
        </div>
      </template>
      <template #footer>
        <button
          v-if="panel === 'agents' && writable"
          class="btn primary"
          :disabled="busy || !remaining"
          @click="pick"
        >
          {{ t('quota.add') }}
        </button>
        <template v-else-if="panel === 'add'">
          <button class="btn" :disabled="busy" @click="panel = 'agents'">{{ t('common.cancel') }}</button>
          <button
            class="btn primary"
            :disabled="busy || !selected.length || selected.length > remaining"
            @click="add"
          >
            {{ t('quota.add') }} ({{ selected.length }})
          </button>
        </template>
      </template>
    </TeamOverlay>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { useQuota } from '../../composables/useQuota'
import {
  addTeamAgentOffer,
  cancelQueuedCall,
  listTeamAgentCandidates,
  revokeTeamAgentOffer,
  teamQueueUsage,
} from '../../services/teamClient'
import type { TeamSummary, TeamAgentCandidate, TeamAgentOffer, TeamCallSummary } from '../../types/team'
import { teamProviderLabel } from '../../utils/teamProvider'
import TeamOverlay from './TeamOverlay.vue'
import TeamAgentPicker from './TeamAgentPicker.vue'
import TeamRoleAvatar from './TeamRoleAvatar.vue'
import TeamRoleEditor from './TeamRoleEditor.vue'
import SessionSyncControl from '../session/SessionSyncControl.vue'

const props = defineProps<{
  room?:import("../../types/team").TeamSession
  rolesEnabled?:boolean
  canJoin?:boolean
  session: string
  user: number
  team?: TeamSummary
  calls: TeamCallSummary[]
  offers: TeamAgentOffer[]
  agentLabel: (id: string) => string
  writable: boolean
}>()
const emit = defineEmits<{ refresh: []; cancelled: [] }>()
const { t } = useLocale()
const { quotaStatus } = useQuota()
const sync = ref<InstanceType<typeof SessionSyncControl>>()
const waiting = computed(() => props.calls.filter((c) => c.state === 'pending' && c.queue_reason))
const active = computed(() => props.offers.filter((o) => o.state === 'active'))
const total = computed(() => active.value.length)
const remaining = computed(() => Math.max(0, (props.team?.agent_limit ?? Infinity) - total.value))
const editor=ref<{source:TeamAgentOffer;create:boolean}>()
const panel = ref<'agents' | 'add' | 'parallel' | 'groups'>()
const usage = ref<Awaited<ReturnType<typeof teamQueueUsage>>>()
const candidates = ref<TeamAgentCandidate[]>([]),
  selected = ref<string[]>([])
const key = (a: TeamAgentCandidate | TeamAgentOffer) => a.daemon_id + ':' + a.provider
const available = computed(() => candidates.value.filter((a) => !active.value.some((o) => key(o) === key(a))))
const busy = ref(false),
  error = ref('')
watch(
  () => quotaStatus.value?.policy_revision ?? quotaStatus.value?.policy_version,
  () => emit('refresh'),
)
function close() {
  if (!busy.value) {
    panel.value = undefined
    error.value = ''
  }
}
function openAgents() {
  panel.value = 'agents'
  emit('refresh')
}
async function request(run: () => Promise<void>) {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    await run()
  } catch (e) {
    error.value = t((e as { code?: string })?.code === 'team_agent_quota_exceeded' ? 'quota.full' : 'quota.failed')
  } finally {
    busy.value = false
  }
}
function inspect(c: TeamCallSummary) {
  if (c.queue_reason === 'quota_sync' || c.queue_reason === 'quota_confirm') {
    sync.value?.open()
    return
  }
  void request(async () => {
    usage.value = await teamQueueUsage(props.session, c.id)
    panel.value = c.queue_reason === 'quota_chats' ? 'groups' : 'parallel'
  })
}
function cancel(c: TeamCallSummary) {
  if (c.can_cancel && confirm(t('quota.confirm')))
    void request(async () => {
      try {
        await cancelQueuedCall(props.session, c.id)
      } finally {
        emit('cancelled')
      }
    })
}
function remove(offer: TeamAgentOffer) {
  const impact = offer.role && offer.active_group_count != null
    ? t('roles.impact', { name:offer.role.name, count:offer.active_group_count }) + '\n' : ''
  if (confirm(impact + t('quota.removeConfirm')))
    void request(async () => {
      try {
        await revokeTeamAgentOffer(offer)
      } finally {
        emit('refresh')
      }
    })
}
function pick() {
  if (!props.team) return
  const id = props.team.id
  void request(async () => {
    candidates.value = await listTeamAgentCandidates(id)
    selected.value = []
    panel.value = 'add'
  })
}
function add() {
  if (!props.team || selected.value.length > remaining.value) return
  const team = props.team
  void request(async () => {
    let revision = team.revision
    try {
      for (const agent of available.value.filter((a) => selected.value.includes(key(a)))) {
        await addTeamAgentOffer(team.id, agent, revision++)
        selected.value = selected.value.filter((id) => id !== key(agent))
      }
      panel.value = 'agents'
    } finally {
      emit('refresh')
    }
  })
}
</script>

<style scoped>
.quota-strip,
.task,
.entry,
.summary {
  display: flex;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
}
.quota-strip,
.task {
  min-height: 39px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border);
}
.quota-strip button,
.task button,
.entry button {
  border: none;
  background: none;
  cursor: pointer;
  white-space: nowrap;
  color: var(--accent);
  font: inherit;
  padding: 5px 0;
}
.queued {
  max-height: 26dvh;
  overflow: auto;
  flex: none;
}
.task,
.notice {
  color: var(--warning, #a96805);
  background: color-mix(in srgb, currentColor 8%, var(--surface));
}
.task div {
  margin-right: auto;
  overflow-wrap: anywhere;
}
.task strong {
  color: var(--fg);
  margin-inline-end: 4px;
}
.task .muted,
small {
  color: var(--fg-secondary);
}
.entry {
  margin: 10px 0;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
}
.entry .danger {
  color: var(--error, #cf3034);
}
small {
  display: block;
  margin-top: 5px;
}
.notice {
  border-radius: 9px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.55;
}
progress {
  width: 100%;
  accent-color: var(--accent);
  height: 6px;
}
@media (max-width: 540px) {
  .task {
    gap: 8px;
    padding: 6px 10px;
    font-size: 12px;
  }
  .task strong {
    display: block;
    margin-bottom: 3px;
  }
  .task button {
    min-height: 40px;
  }
}
.role-links{display:flex;gap:12px;flex-wrap:wrap;margin:6px 0}.role-links button{font:inherit;color:var(--accent);padding:4px 0;border:none;background:none;cursor:pointer}.role-links button:disabled{opacity:.45}
</style>
