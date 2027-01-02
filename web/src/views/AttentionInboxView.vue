<template>
  <div class="attention-inbox-view design-surface content attention-page" :class="{ 'is-mobile': isMobile }">
    <div v-if="!selectedEntry || !isMobile" class="kind-tabs">
      <button type="button" :class="{active:!showResults}" @click="showResults=false">{{t('continuity.pending')}}</button>
      <button type="button" data-testid="session-results" :class="{active:showResults}" @click="showResults=true">{{t('continuity.results')}}</button>
    </div>
    <p v-if="boardMessage" role="status" data-testid="board-target">{{boardMessage}}</p>
    <RecentSessionResults v-if="showResults" :key="String(user?.id)+scopeCopy" :host="scope.type==='daemon'?scope.daemonId:undefined" />
    <div v-else-if="!store.isAvailable.value && !notifications.available.value && !teamInvitations.length && !deliveryInbox.available.value" class="attention-disabled" data-testid="attention-disabled">
      <div class="empty-mark">P</div>
      <p>{{ t('attention.unavailable_copy') }}</p>
    </div>
    <template v-else>
      <header v-if="!isMobile || !selectedEntry" class="inbox-head page-tools">
        <div>
          <p class="inbox-scope">{{ scopeCopy }}</p>
        </div>
        <div class="head-count"><span>{{ t('attention.needs_attention') }}</span><strong>{{ totalAttentionCount }}</strong></div>
      </header>

      <div v-if="notifications.available.value && (!isMobile || !selectedEntry)" class="notification-count" role="status">
        <span>{{ t('attention.needs_attention') }} {{ totalAttentionCount }}</span>
        <span>{{ t('attention.notification.unread_count', { count: notifications.unread.value }) }}</span>
      </div>

      <div v-if="!isMobile || !selectedEntry" class="filter-deck toolbar">
        <div class="lifecycle-tabs segments" role="tablist" :aria-label="t('attention.lifecycle_filters')">
          <button v-for="value in lifecycleOptions" :key="value" type="button"
            :class="{ active: lifecycle === value }" :data-testid="`attention-lifecycle-${value}`"
            @click="setLifecycle(value)">{{ lifecycleLabel(value) }}</button>
        </div>
        <div class="kind-tabs">
          <button type="button" :class="{ active: kind === 'all' }" data-testid="attention-kind-all" @click="kind = 'all'">{{ t('common.all') }}</button>
          <button type="button" :class="{ active: kind === 'approval' }" data-testid="attention-kind-approval" @click="kind = 'approval'">{{ t('attention.kind_approval') }}</button>
          <button type="button" :class="{ active: kind === 'question' }" data-testid="attention-kind-question" @click="kind = 'question'">{{ t('attention.kind_question') }}</button>
          <button type="button" :class="{ active: kind === 'recovery' }" data-testid="attention-kind-recovery" @click="kind = 'recovery'">{{ t('attention.kind_recovery') }}</button>
          <button v-if="scope.type === 'global'" type="button" :class="{ active: kind === 'invitation' }" data-testid="attention-kind-invitation" @click="kind = 'invitation'">{{ t('team.inbox_invitation') }}</button>
          <button v-if="deliveryInbox.available.value && scope.type==='global'" type="button" :class="{active:kind==='delivery'}" data-testid="attention-kind-delivery" @click="kind='delivery';lifecycle='active'">任务验收</button>
          <button v-if="notifications.available.value" type="button" :class="{ active: kind === 'notification' }" data-testid="attention-kind-notification" @click="kind = 'notification'; lifecycle = 'active'">{{ t('attention.notification.category') }}</button>
        </div>
      </div>

      <div class="inbox-stage card list-detail" :class="{ 'detail-only': isMobile && selectedEntry }">
        <section v-if="!isMobile || !selectedEntry" class="queue-panel queue" :aria-label="t('attention.queue')">
          <header><strong>{{ queueTitle }}</strong><span>{{ t(kind === 'notification' ? 'attention.notification.no_action' : 'attention.risk_sorted') }}</span></header>
          <div v-if="visibleEntries.length" class="queue-list">
            <template v-for="entry in visibleEntries" :key="entry.key">
              <AttentionInboxItemRow v-if="entry.type === 'item'" :item="entry.item"
                :selected="selectedKey === entry.key" @select="selectItem(entry.item)" />
              <AttentionRecoveryItemRow v-else-if="entry.type === 'recovery'" :item="entry.item"
                :selected="selectedKey === entry.key" @select="selectRecovery(entry.item)" />
              <SystemNotificationRow v-else-if="entry.type === 'notification'" :item="entry.item" :selected="selectedKey === entry.key" @select="selectNotification(entry.item)" />
              <button v-else-if="entry.type==='delivery'" type="button" class="invitation-row" :class="{selected:selectedKey===entry.key}" :data-delivery-id="entry.item.item_id" @click="selectDelivery(entry.item)"><span class="invite-mark">T</span><span><strong>{{ entry.item.title }}</strong><small>{{ entry.item.attempt_id ? '步骤交付' : '交付' }} v{{ entry.item.version }} · {{ entry.item.kind==='review_required'?'待验收':'需要修改' }}</small></span><span class="invite-arrow">›</span></button>
              <button v-else type="button" class="invitation-row" :class="{ selected: selectedKey === entry.key }" :data-invitation-id="entry.item.id" @click="selectInvitation(entry.item)">
                <span class="invite-mark">T</span><span><strong>{{ t('team.invited_to', { team: entry.item.team_name || entry.item.team_id }) }}</strong><small>{{ entry.item.invited_by_label || t('team.inbox_invitation') }}</small></span><span class="invite-arrow">›</span>
              </button>
            </template>
          </div>
          <div v-else class="queue-empty"><span>✓</span><strong>{{ t('attention.empty') }}</strong><small>{{ t('attention.empty_copy') }}</small></div>
          <button v-if="hasMoreHint" type="button" class="load-more" @click="loadMore">{{ t('attention.load_more') }}</button>
        </section>

        <section v-if="!isMobile && !selectedEntry" class="detail-placeholder queue-detail">
          <span>⌁</span><strong>{{ t('attention.select_item') }}</strong><small>{{ t('attention.select_item_copy') }}</small>
        </section>
        <section v-else-if="selectedDelivery" class="delivery-inbox-detail"><button v-if="isMobile" class="btn" @click="selectedKey=''">返回提醒</button><h2>{{ selectedDelivery.title }}</h2><RouterLink :to="{path:'/teams',query:{team:selectedDelivery.team_id,tab:'tasks',task:selectedDelivery.task_id}}">打开团队任务 ›</RouterLink><TeamTaskDeliveryPanel :key="selectedDelivery.item_id" :task-id="selectedDelivery.task_id" :attempt-id="selectedDelivery.attempt_id || undefined" :current-user-id="user?.id||0" :onRevoked="revokeDelivery(selectedDelivery.team_id)" /></section>
        <AttentionInboxDetail v-else-if="selectedItem" :key="selectedKey" :feedback="feedback" :marking="store.markingSeen(selectedItem.item_id)" :item="selectedItem" :actions="store.allowedActions(selectedItem)"
          :read-only="store.capabilities.value.mode === 'observe'" :mobile="isMobile" :busy="busy"
          :pending="store.decision(interactionTarget(selectedItem)).phase === 'unknown'"
          @verify="store.verify(interactionTarget(selectedItem))"
          @submit="submit" @snooze="snooze" @restore="restore" @open-session="openSession" @close="selectedKey = ''" />
        <AttentionRecoveryDetail v-else-if="selectedRecovery" :feedback="feedback" :item="selectedRecovery" :mobile="isMobile" :busy="busy"
          @snooze="snoozeRecovery" @restore="restoreRecovery" @open-host="openHost" @close="selectedKey = ''" />
        <SystemNotificationDetail v-else-if="selectedNotification" :item="selectedNotification" :scope="scope" :mobile="isMobile" @close="selectedKey = ''" />
        <section v-else-if="selectedInvitation" class="invitation-detail" data-testid="team-invitation-detail">
          <button v-if="isMobile" type="button" class="invite-back" @click="selectedKey = ''">← {{ t('attention.queue') }}</button>
          <span class="invite-detail-mark">T</span>
          <p>{{ t('team.inbox_invitation') }}</p>
          <h2>{{ t('team.invited_to', { team: selectedInvitation.team_name || selectedInvitation.team_id }) }}</h2>
          <p>{{ t('team.invited_by', { inviter: selectedInvitation.invited_by_label || selectedInvitation.invited_by_user_id }) }}</p>
          <div><button type="button" class="btn btn-secondary" :disabled="busy" data-testid="team-invitation-decline" @click="respondInvitation('decline')">{{ t('team.decline') }}</button><button type="button" class="btn btn-primary" :disabled="busy" data-testid="team-invitation-accept" @click="respondInvitation('accept')">{{ t('team.accept') }}</button></div>
        </section>
      </div>
      <p v-if="deliveryInbox.error.value" class="inbox-error" role="status">{{ deliveryInbox.error.value }}</p>
      <p v-if="store.errorMessage.value || invitationError" class="inbox-error" role="status">{{ invitationError || store.errorMessage.value }}</p>
      <p v-if="notifications.error.value && notifications.available.value" class="inbox-error" role="status">{{ t('attention.notification.load_failed') }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { interactionTarget } from '../composables/useAttentionInbox'
import {useAuth} from '../composables/useAuth'
import {useTeamDeliveryInbox} from '../composables/useTeamDeliveryInbox'
import {markDeliverySeen} from '../services/teamDeliveryClient'
import type {DeliveryReminder} from '../types/teamDelivery'
import TeamTaskDeliveryPanel from '../components/team/TeamTaskDeliveryPanel.vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AttentionInboxDetail from '../components/attention-inbox/AttentionInboxDetail.vue'
import AttentionInboxItemRow from '../components/attention-inbox/AttentionInboxItemRow.vue'
import AttentionRecoveryDetail from '../components/attention-inbox/AttentionRecoveryDetail.vue'
import AttentionRecoveryItemRow from '../components/attention-inbox/AttentionRecoveryItemRow.vue'
import SystemNotificationRow from '../components/attention-inbox/SystemNotificationRow.vue'
import SystemNotificationDetail from '../components/attention-inbox/SystemNotificationDetail.vue'
import { createSystemNotificationStore } from '../composables/useSystemNotifications'
import { useAttentionInbox, type AttentionInboxStore, type AttentionLifecycleFilter } from '../composables/useAttentionInbox'
import { useLocale } from '../composables/useLocale'
import { useResponsiveLayout } from '../composables/useResponsiveLayout'
import { listMyInvitations, respondToTeamInvitation, TeamApiError } from '../services/teamClient'
import type { AttentionActionID, AttentionInboxDisplayKind, AttentionInboxItem, AttentionInboxScope, AttentionRecoveryItem, SystemNotification } from '../types/attentionInbox'
import type { TeamInvitation } from '../types/team'

import RecentSessionResults from '../components/RecentSessionResults.vue'
const showResults=ref(false)
const props = defineProps<{ store?: AttentionInboxStore; notificationStore?: ReturnType<typeof createSystemNotificationStore> }>()
const store = props.store ?? useAttentionInbox()
const notifications = props.notificationStore ?? createSystemNotificationStore()
const route = useRoute()
const router = useRouter()
const { t } = useLocale()
const { isMobile } = useResponsiveLayout()
const {user}=useAuth()
const lifecycle = ref<AttentionLifecycleFilter>('active')
const kind = ref<'all' | AttentionInboxDisplayKind | 'invitation' | 'notification' | 'delivery'>('all')
const selectedKey = ref('')
const busy = ref(false)
const teamInvitations = ref<TeamInvitation[]>([])
const invitationError = ref('')
const lifecycleOptions: AttentionLifecycleFilter[] = ['active', 'snoozed', 'handled']

const scope = computed<AttentionInboxScope>(() => typeof route.query.daemon_id === 'string' && route.query.daemon_id
  ? { type: 'daemon', daemonId: route.query.daemon_id, daemonName: typeof route.query.daemon_name === 'string' ? route.query.daemon_name : undefined }
  : { type: 'global' })
const deliveryInbox=useTeamDeliveryInbox(()=>scope.value.type==='global')
const scopeCopy = computed(() => scope.value.type === 'daemon'
  ? t('attention.daemon_scope', { name: scope.value.daemonName || scope.value.daemonId })
  : t('attention.global_scope'))
const visibleEntries = computed(() => {
  const entries: Array<
    | { type: 'delivery'; key: string; item: DeliveryReminder }
    | { type: 'item'; key: string; item: AttentionInboxItem }
    | { type: 'recovery'; key: string; item: AttentionRecoveryItem }
    | { type: 'invitation'; key: string; item: TeamInvitation }
    | { type: 'notification'; key: string; item: SystemNotification }
  > = []
  if (kind.value !== 'recovery' && kind.value !== 'invitation' && store.isAvailable.value) {
    entries.push(...store.itemsFor(scope.value, lifecycle.value)
      .filter(item => kind.value === 'all' || item.kind === kind.value)
      .map(item => ({ type: 'item' as const, key: `item:${item.item_id}`, item })))
  }
  if (kind.value === 'all' || kind.value === 'recovery') {
    if (store.isAvailable.value) entries.push(...store.recoveryItemsFor(scope.value, lifecycle.value)
      .map(item => ({ type: 'recovery' as const, key: `recovery:${item.recovery_id}`, item })))
  }
  if (scope.value.type === 'global' && lifecycle.value === 'active' && (kind.value === 'all' || kind.value === 'invitation')) {
    entries.push(...teamInvitations.value.map(item => ({ type: 'invitation' as const, key: `invitation:${item.id}`, item })))
  }
  if (kind.value === 'all' || kind.value === 'notification') {
    entries.push(...notifications.items.value.filter(item => kind.value === 'notification'
      ? lifecycle.value === 'active' || (lifecycle.value === 'snoozed' ? !item.read_at : !!item.read_at)
      : lifecycle.value === 'active' ? !item.read_at : lifecycle.value === 'handled' && !!item.read_at)
      .map(item => ({ type: 'notification' as const, key: `notification:${item.notification_id}`, item })))
  }
  if(scope.value.type==='global'&&lifecycle.value==='active'&&(kind.value==='all'||kind.value==='delivery'))entries.push(...deliveryInbox.items.value.map(item=>({type:'delivery' as const,key:`delivery:${item.item_id}`,item})))
  return entries
})
const selectedItem = computed(() => selectedKey.value.startsWith('item:')
  ? store.itemById(selectedKey.value.slice(5)) : undefined)
const selectedRecovery = computed(() => selectedKey.value.startsWith('recovery:')
  ? store.recoveryById(selectedKey.value.slice(9)) : undefined)
const selectedInvitation = computed(() => selectedKey.value.startsWith('invitation:')
  ? teamInvitations.value.find(invitation => invitation.id === selectedKey.value.slice(11)) : undefined)
const selectedNotification = computed(() => selectedKey.value.startsWith('notification:') ? notifications.items.value.find(item => item.notification_id === selectedKey.value.slice(13)) : undefined)
const selectedDelivery=computed(()=>selectedKey.value.startsWith('delivery:')?deliveryInbox.items.value.find(i=>i.item_id===selectedKey.value.slice(9)):undefined)
// The detail panel purges its task before emitting revoked. Bind the team
// while rendering, before the purge removes the selected reminder.
function revokeDelivery(team: string) {
  return () => { selectedKey.value = ''; deliveryInbox.revokeTeam(team) }
}
async function selectDelivery(item:DeliveryReminder){selectedKey.value=`delivery:${item.item_id}`;try{await markDeliverySeen(item.item_id)}catch{await deliveryInbox.refresh()}}
const selectedEntry = computed(() => selectedItem.value ?? selectedRecovery.value ?? selectedInvitation.value ?? selectedNotification.value ?? selectedDelivery.value)
const totalAttentionCount = computed(() => store.attentionCount(scope.value) + (scope.value.type === 'global' ? teamInvitations.value.length + deliveryInbox.items.value.length : 0))
const queueTitle = computed(() => kind.value === 'notification' ? t('attention.notification.category') : lifecycle.value === 'active' ? t('attention.needs_action') : lifecycleLabel(lifecycle.value))
const hasMoreHint = computed(() => (kind.value !== 'notification' && store.hasMore(scope.value)) || ((kind.value === 'notification' || kind.value === 'all') && !!notifications.nextCursor.value))
async function loadMore() {
  await Promise.all([kind.value !== 'notification' ? store.loadMore(scope.value) : Promise.resolve(),
    kind.value === 'notification' || kind.value === 'all' ? notifications.refresh(scope.value, true) : Promise.resolve()])
}

function lifecycleLabel(value: AttentionLifecycleFilter): string {
  if (kind.value === 'notification') return t(`attention.notification.filter.${value}`)
  return t(`attention.lifecycle.${value}`)
}
function setLifecycle(value: AttentionLifecycleFilter): void {
  lifecycle.value = value
  if (kind.value !== 'notification') kind.value = 'all'
  selectedKey.value = ''
}
async function selectNotification(item: SystemNotification) {
  kind.value = 'notification'; lifecycle.value = 'active'; selectedKey.value = `notification:${item.notification_id}`
  await notifications.markRead(item)
}
async function selectItem(item: AttentionInboxItem): Promise<void> {
  selectedKey.value = `item:${item.item_id}`
  if (!item.seen_at) await store.markSeen(item.item_id)
}
async function selectRecovery(item: AttentionRecoveryItem): Promise<void> {
  selectedKey.value = `recovery:${item.recovery_id}`
  if (!item.seen_at) await store.markRecoverySeen(item.recovery_id)
}
function selectInvitation(invitation: TeamInvitation): void { selectedKey.value = `invitation:${invitation.id}` }
async function loadTeamInvitations(): Promise<void> {
  invitationError.value = ''
  try { teamInvitations.value = await listMyInvitations() }
  catch (failure) {
    teamInvitations.value = []
    // Personal inboxes also load invitations. An account without Team access
    // has no invitations; that capability boundary is not an inbox failure.
    if (failure instanceof TeamApiError && failure.status === 403 && failure.code === 'team_access_denied') return
    invitationError.value = failure instanceof Error ? failure.message : t('common.error')
  }
}
async function respondInvitation(action: 'accept' | 'decline'): Promise<void> {
  if (!selectedInvitation.value) return
  const token = epoch
  busy.value = true; invitationError.value = ''
  const invitation = selectedInvitation.value
  try {
    await respondToTeamInvitation(invitation, action)
    if (epoch !== token) return
    teamInvitations.value = teamInvitations.value.filter(current => current.id !== invitation.id)
    selectedKey.value = ''
    if (action === 'accept') await router.push({ path: '/teams', query: { team: invitation.team_id, tab: 'members' } })
  } catch (failure) { if (epoch === token) invitationError.value = failure instanceof Error ? failure.message : t('common.error') }
  finally { if (epoch === token) busy.value = false }
}
let epoch = 0
const feedback = ref('')
function invalidate() {
  ++epoch
  busy.value = false
  feedback.value = ''
}
watch([selectedKey, () => user.value?.id, showResults, scope, kind, lifecycle], invalidate, {flush: 'sync'})
onBeforeUnmount(invalidate)

async function act(work: (valid: () => boolean) => Promise<boolean>, decision = false) {
  if (busy.value) return
  const token = epoch
  const current = () => epoch === token
  busy.value = true
  feedback.value = decision ? '' : 'attention.saving_change'
  let ok = false
  try {
    ok = await work(current)
  } finally {
    if (current()) {
      busy.value = false
      feedback.value = ok ? '' : decision ? 'attention.check_decision' : 'attention.check_change'
      if (ok && !decision) selectedKey.value = ''
    }
  }
}
function submit(actionID: AttentionActionID, answers?: string[][]) {
  const item = selectedItem.value
  if (item) return act(valid => store.submit(item.item_id, actionID, answers, valid), true)
}
function snooze() {
  const item = selectedItem.value
  if (item) return act(valid => store.snooze(item.item_id, new Date(Date.now() + 30 * 60_000), valid))
}
function restore() {
  const item = selectedItem.value
  if (item) return act(valid => store.restore(item.item_id, valid))
}
function snoozeRecovery() {
  const item = selectedRecovery.value
  if (item) return act(valid => store.snoozeRecovery(item.recovery_id, new Date(Date.now() + 30 * 60_000), valid))
}
function restoreRecovery() {
  const item = selectedRecovery.value
  if (item) return act(valid => store.restoreRecovery(item.recovery_id, valid))
}
function openSession(): void {
  if (selectedItem.value) void router.push({path: `/session/${encodeURIComponent(selectedItem.value.session.id)}`, query: {request_id: selectedItem.value.request_id}})
}
function openHost(): void {
  if (selectedRecovery.value) {
    void router.push({ path: '/hosts', query: { daemon_id: selectedRecovery.value.navigation.daemon_id } })
  }
}

import { useInboxTarget } from '../board/useInboxTarget'
const {linked: boardLinked, message: boardMessage} = useInboxTarget(
  store, scope, () => user.value?.id, selectedKey, lifecycle,
  () => { showResults.value = false; kind.value = 'all'; lifecycle.value = 'active' },
)
watch(visibleEntries, entries => {
  if (boardLinked.value) {
    if (selectedKey.value && !entries.some(entry => entry.key === selectedKey.value)) selectedKey.value = ''
    return
  }
  const selectedIsVisible = selectedKey.value && entries.some(entry => entry.key === selectedKey.value)
  if (!selectedIsVisible) selectedKey.value = !isMobile.value && entries.length ? entries[0].key : ''
})
watch(selectedKey, key => notifications.pin(key.startsWith('notification:') ? key.slice(13) : undefined))
watch(scope, async nextScope => {
  selectedKey.value = ''
  await Promise.all([boardLinked.value ? undefined : store.refresh(nextScope), notifications.refresh(nextScope)])
  if (boardLinked.value) return
  if (!selectedKey.value && !isMobile.value && visibleEntries.value.length) selectedKey.value = visibleEntries.value[0].key
})
onMounted(async () => {
  await Promise.all([boardLinked.value ? undefined : store.refresh(scope.value), loadTeamInvitations(), props.notificationStore ? notifications.refresh(scope.value) : notifications.start(scope.value)])
  if (boardLinked.value) return
  const invitationID = typeof route.query.invitation_id === 'string' ? route.query.invitation_id : ''
  if (invitationID && teamInvitations.value.some(invitation => invitation.id === invitationID)) selectedKey.value = `invitation:${invitationID}`
  if (!isMobile.value && visibleEntries.value.length) selectedKey.value = visibleEntries.value[0].key
})
onBeforeUnmount(() => { if (!props.notificationStore) notifications.stop() })
</script>

<style scoped>
.delivery-inbox-detail{padding:24px;min-width:0;overflow:auto}.delivery-inbox-detail h2{font-size:17px}.delivery-inbox-detail>a{color:var(--accent);font-size:12px}
.attention-inbox-view { width: min(1280px, calc(100% - 48px)); min-height: calc(100dvh - 118px); margin: 0 auto; padding: 31px 0 44px; color: var(--fg); }
.inbox-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; margin-bottom: 21px; }
.inbox-scope { margin: 0; color: var(--fg-secondary); font-size: 13px; }
.head-count { display: flex; align-items: baseline; gap: 9px; color: var(--fg-tertiary); font-size: 11px; }
.head-count strong { color: var(--warning); font: 680 34px/1 var(--font-display, var(--font-body)); }
.notification-count { display: flex; flex-wrap: wrap; gap: 16px; margin: 0 0 12px; color: var(--accent); font-size: 12px; }.notification-count > span:first-child { color: var(--fg-secondary); }
.filter-deck { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 14px; }
.lifecycle-tabs, .kind-tabs { display: flex; padding: 4px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); }
.filter-deck button { min-height: 31px; padding: 0 12px; border: 0; border-radius: var(--radius-full); color: var(--fg-tertiary); background: transparent; font-size: 11px; font-weight: 650; cursor: pointer; }
.filter-deck button.active { color: var(--accent); background: var(--accent-muted); }
.inbox-stage { min-height: 586px; display: grid; grid-template-columns: minmax(340px, .84fr) minmax(420px, 1.16fr); overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: 0 28px 70px rgba(0,0,0,.18); }
.queue-panel { min-width: 0; display: flex; flex-direction: column; border-right: 1px solid var(--border); background: color-mix(in srgb, var(--surface) 90%, var(--bg)); }
.queue-panel > header { display: flex; justify-content: space-between; padding: 16px; border-bottom: 1px solid var(--border); }
.queue-panel > header strong { font-size: 12px; }.queue-panel > header span { color: var(--fg-tertiary); font-size: 10px; }
.queue-list { display: grid; gap: 2px; padding: 6px; }
.queue-empty, .detail-placeholder, .attention-disabled { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; min-height: 360px; color: var(--fg-tertiary); text-align: center; }
.queue-empty > span, .detail-placeholder > span { display: grid; width: 42px; height: 42px; place-items: center; border: 1px solid var(--border); border-radius: 50%; color: var(--success); background: var(--surface-hover); }
.queue-empty strong, .detail-placeholder strong { color: var(--fg-secondary); font-size: 13px; }.queue-empty small, .detail-placeholder small { max-width: 280px; }
.load-more { margin: auto 14px 14px; padding: 9px; border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--fg-secondary); background: var(--surface-hover); }
.detail-placeholder { min-height: 100%; }.attention-disabled { min-height: 70dvh; }.empty-mark { display: grid; width: 54px; height: 54px; place-items: center; border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); border-radius: 16px; color: var(--accent); background: var(--accent-muted); font-size: 23px; font-weight: 800; }
.attention-disabled p { max-width: 420px; margin: 0; }
.inbox-error { margin: 12px 0 0; color: var(--error); font-size: 12px; }
.invitation-row { width: 100%; min-height: 76px; display: flex; align-items: center; gap: 11px; padding: 12px; border: 1px solid transparent; border-radius: var(--radius-md); color: var(--fg); background: transparent; text-align: left; cursor: pointer; }.invitation-row:hover, .invitation-row.selected { border-color: var(--accent-muted); background: var(--accent-subtle); }.invite-mark, .invite-detail-mark { width: 34px; height: 34px; display: grid; place-items: center; flex: 0 0 auto; border-radius: 10px; color: var(--accent); background: var(--accent-muted); font-weight: 800; }.invitation-row > span:nth-child(2) { min-width: 0; display: grid; gap: 6px; flex: 1; }.invitation-row strong { overflow: hidden; font-size: 12px; text-overflow: ellipsis; }.invitation-row small { color: var(--fg-tertiary); font-size: 10px; }.invite-arrow { color: var(--fg-tertiary); font-size: 22px; }
.invitation-detail { min-height: 100%; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; padding: clamp(28px, 6vw, 70px); }.invite-detail-mark { width: 48px; height: 48px; margin-bottom: 20px; font-size: 19px; }.invitation-detail > p { max-width: 520px; color: var(--fg-secondary); font-size: 12px; line-height: 1.7; }.invitation-detail > p:first-of-type { margin: 0 0 8px; color: var(--accent); font: 700 10px var(--font-mono); letter-spacing: .12em; text-transform: uppercase; }.invitation-detail h2 { margin: 0; font-size: 24px; line-height: 1.35; }.invitation-detail > div { display: flex; gap: 8px; margin-top: 22px; }.invite-back { margin-bottom: 24px; border: 0; color: var(--fg-secondary); background: transparent; }
@media (max-width: 820px) {
  .attention-inbox-view { width: 100%; min-height: 100dvh; padding: 18px 14px max(28px, env(safe-area-inset-bottom)); }
  .inbox-head { align-items: flex-start; }.head-count { flex-direction: column; align-items: flex-end; gap: 3px; }
  .filter-deck { align-items: stretch; flex-direction: column; }.lifecycle-tabs { display: grid; grid-template-columns: repeat(3, 1fr); border-radius: var(--radius-md); }.kind-tabs { display: grid; grid-template-columns: repeat(4, 1fr); border-radius: var(--radius-md); }
  .filter-deck button { border-radius: var(--radius-sm); }.kind-tabs { display: flex; flex-wrap: wrap; }
  .inbox-stage { min-height: calc(100dvh - 245px); display: block; border-radius: var(--radius-md); }
  .inbox-stage.detail-only { min-height: calc(100dvh - 36px); }.queue-panel { min-height: inherit; border-right: 0; }
}
</style>
