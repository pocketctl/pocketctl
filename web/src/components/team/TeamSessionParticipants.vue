<template>
  <ActionList v-if="!configuredBinding" :title="mode === 'picker' ? t('workspace.add_members') : mode === 'members' ? t('workspace.members') : t('workspace.participants')" :width="520" mobile-sheet :back="mode !== 'summary'" @back="mode='summary'" @close="!busy && emit('close')">
    <div class="participants-body participants-roster" data-testid="team-session-participants">
      <template v-if="mode === 'picker'">
        <input v-model="memberQuery" type="search" :aria-label="t('workspace.member_search')" :placeholder="t('workspace.member_search')" />
        <div v-if="searchedMembers.length" class="roster-list">
          <label v-for="member in searchedMembers" :key="member.id" class="member-option" :class="{joined:participantIDs.has(member.user_id)}">
            <input v-model="selectedUserIDs" type="checkbox" :value="member.user_id" :disabled="busy || participantIDs.has(member.user_id) || !canManage" />
            <span class="avatar">{{ member.display_label.charAt(0).toUpperCase() }}</span>
            <span><strong>{{ member.display_label }}</strong><small>{{ t(participantIDs.has(member.user_id) ? 'workspace.member_joined' : 'workspace.member_available') }}</small></span>
          </label>
        </div>
        <p v-else class="roster-note">{{ t('workspace.no_match') }}</p>
      </template>
      <section v-else>
        <header class="roster-heading">
          <h3>{{ t('workspace.members') }} <span>{{ activeParticipants.length }}</span></h3>
          <button v-if="canManage && availableMembers.length" class="roster-button add-members" type="button" @click="openPicker">{{ t('workspace.add_members') }}</button>
        </header>
        <input v-if="mode === 'members'" v-model="memberQuery" type="search" :aria-label="t('workspace.member_search')" :placeholder="t('workspace.member_search')" />
        <p v-if="mode === 'members' && !shownParticipants.length" class="roster-note">{{ t('workspace.no_match') }}</p>
        <div v-else class="roster-list">
          <div v-for="participant in shownParticipants" :key="participant.id" class="person-row">
            <span class="avatar" aria-hidden="true">{{ memberLabel(participant.user_id).charAt(0).toUpperCase() }}</span>
            <strong>{{ memberLabel(participant.user_id) }}</strong>
            <small>{{ participant.user_id === currentUserId ? t('team.me') : t('team.member') }}</small>
            <button v-if="canManage && participant.user_id !== session.creator_user_id" type="button" class="roster-button quiet" :disabled="busy" @click="remove(participant.user_id)">{{ t('memory.loadout.remove') }}</button>
          </div>
          <button v-if="mode === 'summary' && activeParticipants.length > 5" type="button" class="action-item" @click="mode='members'; memberQuery=''">{{ t('workspace.all_members', {count:activeParticipants.length}) }}</button>
        </div>
      </section>
      <section v-if="mode === 'summary'">
        <header class="roster-heading"><h3>{{ t('replica.session_agents') }} <span>{{ session.agent_bindings.length }}</span></h3></header>
        <div v-if="session.agent_bindings.length" class="roster-list">
          <div v-for="binding in session.agent_bindings" :key="binding.id" class="agent-row">
            <div class="agent-identity">
              <strong><template v-if="binding.role"><TeamRoleAvatar :avatar="binding.role.avatar"/> {{binding.role.name}} · </template>{{ teamProviderLabel(binding.provider) }}</strong>
              <span class="agent-status"><i :class="['availability-dot', binding.availability]" aria-hidden="true"></i>{{ teamAvailabilityLabel(binding.availability) }}</span>
              <small>{{ offersByID.get(binding.offer_id)?.host_display_name || binding.daemon_id }}</small>
            </div>
            <div class="roster-actions">
              <button v-if="agentConfigEnabled" class="roster-button" type="button" @click="configuredBinding=binding">{{ t('team.agent_config_details') }}</button>
              <RouterLink v-if="binding.owner_user_id === currentUserId && binding.native_session_id" class="roster-button" :to="nativeSessionLink(binding.native_session_id)">{{ t('workspace.native_session') }}</RouterLink>
              <button v-if="binding.state === 'active' && ownOfferIDs.has(binding.offer_id)" class="roster-button quiet" type="button" :disabled="!canChangeBindings" @click="toggleBinding(binding.offer_id)">{{ t('workspace.withdraw') }}</button>
            </div>
          </div>
        </div>
        <p v-if="session.agent_bindings.length" class="roster-note">{{ t('workspace.agent_owner_boundary') }}</p>
      </section>
      <section v-if="mode === 'summary' && availableOffers.length">
        <header class="roster-heading"><h3>{{ t('workspace.my_agents') }}</h3></header>
        <div class="roster-list">
          <div v-for="offer in availableOffers" :key="offer.id" class="agent-row">
            <div class="agent-identity"><strong><template v-if="offer.role"><TeamRoleAvatar :avatar="offer.role.avatar"/> {{offer.role.name}} · </template>{{ teamProviderLabel(offer.provider) }}</strong><small>{{ offer.host_display_name || offer.daemon_id }}</small></div>
            <button class="roster-button" type="button" :disabled="!canChangeBindings || !offer.managed_callable" @click="toggleBinding(offer.id)">{{ t('workspace.join_session') }}</button>
          </div>
        </div>
      </section>
      <form v-if="mode === 'summary' && session.round_budget !== undefined" :id="settingsFormId" @submit.prevent="saveSettings">
        <TeamReplySettings v-model:auto-reply="autoReply" v-model:budget="budget" :minimum="session.rounds_used" :disabled="busy || !canManage" />
      </form>
      <p v-if="error" class="panel-error" role="alert">{{ error }}</p>
    </div>
    <template v-if="mode === 'picker' || showSaveSettings" #footer>
      <template v-if="mode === 'picker'">
        <span class="member-selection">{{ t('workspace.members_selected', {count:selectedUserIDs.length}) }}</span>
        <button class="primary member-confirm" type="button" :disabled="busy || !canManage || !selectedUserIDs.length" @click="add">{{ t('workspace.add_selected') }}</button>
      </template>
      <button v-else class="primary save-settings" :form="settingsFormId" type="submit" :disabled="!canSaveSettings">
        {{ t(savingSettings ? 'workspace.saving' : 'team.reply_save') }}
      </button>
    </template>
  </ActionList>
  <TeamAgentConfigPanel v-if="configuredBinding" :team-i-d="session.team_id" :session="session" :offer="configuredBinding" :current-user-i-d="currentUserId" @saved="refreshConfig" @close="configuredBinding=null" />
</template>

<script setup lang="ts">
import TeamRoleAvatar from './TeamRoleAvatar.vue'
import '../../assets/team-participants.css'
import TeamReplySettings from './TeamReplySettings.vue'
import TeamAgentConfigPanel from './TeamAgentConfigPanel.vue'
import type {TeamSessionAgentBinding} from '../../types/team'
const configuredBinding=ref<TeamSessionAgentBinding|null>(null)
async function refreshConfig(){emit('updated',await getTeamSession(props.session.id))}

import { teamProviderLabel } from '../../utils/teamProvider'
import { computed, ref, useId, watch } from 'vue'
import ActionList from '../ActionList.vue'
import {teamAvailabilityLabel} from '../../utils/teamLabels'
import { useLocale } from '../../composables/useLocale'
import { updateTeamSession, getTeamSession, setTeamSessionAgentBinding, setTeamSessionParticipant } from '../../services/teamClient'
import type { TeamAgentOffer, TeamMember, TeamSession } from '../../types/team'

const props = withDefaults(defineProps<{ session: TeamSession; members: TeamMember[]; currentUserId: number; offers?: TeamAgentOffer[]; writesEnabled?: boolean; agentConfigEnabled?:boolean }>(),{offers:()=>[],writesEnabled:false})
const emit = defineEmits<{ close: []; updated: [session: TeamSession] }>()
const { t } = useLocale()
const mode = ref<'summary'|'members'|'picker'>('summary'), memberQuery = ref(''), selectedUserIDs = ref<number[]>([]), busy = ref(false), error = ref('')
const budget = ref(props.session.round_budget ?? 3), autoReply = ref(props.session.auto_reply ?? false)
const settingsFormId = useId()
const savingSettings = ref(false)
const showSaveSettings = computed(() => mode.value === 'summary' && canManage.value && props.session.round_budget !== undefined)
const canSaveSettings = computed(() => showSaveSettings.value && !busy.value
  && Number.isInteger(budget.value) && budget.value >= Math.max(1, props.session.rounds_used ?? 0) && budget.value <= 1000
  && (budget.value !== props.session.round_budget || autoReply.value !== props.session.auto_reply))
let editingSession = props.session
watch(() => props.session, session => {
  if (budget.value === editingSession.round_budget && autoReply.value === editingSession.auto_reply) {
    budget.value = session.round_budget ?? 3
    autoReply.value = session.auto_reply ?? false
    editingSession = session
  }
})
async function saveSettings() {
  if (!canSaveSettings.value) return
  savingSettings.value = true
  busy.value = true
  error.value = ''
  try {
    editingSession = await updateTeamSession(editingSession, {round_budget:budget.value, auto_reply:autoReply.value})
    emit('updated', editingSession)
  } catch (failure) { error.value = failureMessage(failure) }
  finally { savingSettings.value = false; busy.value = false }
}
const ownOffers = computed(()=>props.offers.filter(offer=>offer.owner_user_id===props.currentUserId && offer.state==='active'))
const offersByID = computed(() => new Map(props.offers.map(offer => [offer.id, offer])))
const ownOfferIDs = computed(() => new Set(ownOffers.value.map(offer => offer.id)))
const availableOffers = computed(() => ownOffers.value.filter(offer => !isBound(offer.id)))
const canChangeBindings = computed(() => !busy.value && props.writesEnabled && ['active','paused'].includes(props.session.state))
function isBound(id:string){return props.session.agent_bindings.some(binding=>binding.offer_id===id && binding.state==='active')}
async function toggleBinding(id:string){if(busy.value || !props.writesEnabled)return;if(isBound(id) && !window.confirm("撤回后该 Agent 不再接收此会话的新调用，已接受的调用会继续结算。确认撤回？"))return;busy.value=true;error.value='';try {const current=await getTeamSession(props.session.id);emit('updated',await setTeamSessionAgentBinding(current,id,!isBound(id)))}catch(failure){error.value=failureMessage(failure)}finally{busy.value=false}}
const canManage = computed(() => props.writesEnabled && props.session.creator_user_id === props.currentUserId && ['active','paused'].includes(props.session.state))
const participantIDs = computed(() => new Set(props.session.participants.filter(participant=>participant.state==='active').map(participant => participant.user_id)))
const availableMembers = computed(() => props.members.filter(member => member.state === 'active' && !participantIDs.value.has(member.user_id)))
const activeParticipants = computed(() => props.session.participants.filter(participant => participant.state === 'active'))
const shownParticipants = computed(() => mode.value === 'members' ? activeParticipants.value.filter(participant => memberLabel(participant.user_id).toLowerCase().includes(memberQuery.value.trim().toLowerCase())) : activeParticipants.value.slice(0,5))
const searchedMembers = computed(() => props.members.filter(member => member.state === 'active' && member.display_label.toLowerCase().includes(memberQuery.value.trim().toLowerCase())))
function openPicker() { selectedUserIDs.value=[]; memberQuery.value=''; mode.value='picker' }
function memberLabel(userID: number): string { return props.members.find(member => member.user_id === userID)?.display_label ?? t('workspace.user_label', {id:userID}) }
function nativeSessionLink(nativeSessionID: string): string { return `/session/${encodeURIComponent(nativeSessionID)}?return_team_session=${encodeURIComponent(props.session.id)}&team=${encodeURIComponent(props.session.team_id)}` }
function failureMessage(failure: unknown): string { return failure instanceof Error ? failure.message : t('workspace.operation_failed') }
async function add(): Promise<void> {
  if (busy.value || !canManage.value || !selectedUserIDs.value.length) return
  busy.value = true; error.value = ''
  try {
    let current = await getTeamSession(props.session.id)
    for (const userID of [...selectedUserIDs.value]) {
      if (!availableMembers.value.some(member => member.user_id === userID)) continue
      current = await setTeamSessionParticipant(current, userID, true)
      selectedUserIDs.value = selectedUserIDs.value.filter(id => id !== userID)
      emit('updated', current)
    }
    mode.value='summary'
  } catch (failure) { error.value = failureMessage(failure) } finally { busy.value = false }
}
async function remove(userID: number): Promise<void> {
  if (busy.value || !canManage.value) return
  busy.value = true; error.value = ''
  try { emit('updated', await setTeamSessionParticipant(props.session, userID, false)) }
  catch (failure) { error.value = failureMessage(failure) } finally { busy.value = false }
}
</script>

<style scoped>
.member-selection { flex: 1; color: var(--fg-secondary) }
.workspace-action-list > footer > .member-confirm { flex: none }
.workspace-action-list > footer > .save-settings {
  flex: 0 1 auto;
  margin-inline-start: auto;
  min-height: 36px;
  padding-inline: 18px;
  font-weight: 600;
}
.save-settings:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
@media (max-width: 767px) {
  .workspace-action-list > footer > .save-settings { flex: 1; min-height: 44px }
}
</style>
