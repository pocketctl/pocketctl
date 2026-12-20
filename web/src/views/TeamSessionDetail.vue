<template>
  <div class="team-session-layout session-reading-layout" :class="{ 'session-fullscreen': sessionFullscreen }" data-testid="team-session-detail">
    <aside class="session-panel">
      <TeamSessionBrowser v-if="browseScope.type === 'team'" ref="teamBrowser" :key="browseScope.teamId" :team-id="browseScope.teamId" :idle-polling="idlePolling" :current-session-id="sessionID" :current-team-id="teamID" @update:scope="changeScope" @filtered="outsideBrowse = $event" @updated="applyBrowserUpdate" />
      <PersonalSessionBrowser v-else @update:scope="changeScope" />
    </aside>

    <main v-if="accessRevoked" class="conversation session-reading-pane" data-testid="team-access-lost">
      <div class="access-lost" role="status">
        <span>{{ t('workspace.room_access_lost') }}</span>
        <RouterLink :to="listLink">{{ t('workspace.return_session_list') }}</RouterLink>
      </div>
    </main>
    <main v-else class="conversation session-reading-pane" :style="{'--composer-reserve': composerHeight + 'px'}">
      <div v-if="browseScope.type === 'personal' || outsideBrowse" class="session-filter-notice" role="status"><span> {{ t('workspace.outside_filter_hint') }} </span><button @click="revealCurrent"> {{ t('workspace.reveal_in_list') }} </button></div>
      <header class="conversation-header">
        <RouterLink class="mobile-back" :aria-label="t('workspace.return_session_list')" :to="listLink">‹</RouterLink>
        <div class="title-copy"><strong>{{ session?.title || t('common.loading') }}</strong><span>{{ t('workspace.session_summary', {team: teams.find(team => team.id === teamID)?.name || t('team.name'), members: session?.participants.filter(p => p.state === 'active').length || 0, agents: session?.agent_bindings.filter(b => b.state === 'active').length || 0}) }}</span></div>
        <div class="header-actions">
          <span v-if="session" :class="['session-state', session.state]">{{ stateLabel(session.state) }}</span>
          <div class="session-id-box">
            <span>{{ sessionID.slice(0, 8) }}</span>
            <button type="button" :aria-label="copyLabel" :title="copyLabel" @click="copySessionID">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path v-if="copied" d="M20 6L9 17l-5-5" />
                <template v-else><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></template>
              </svg>
            </button>
          </div>
          <SessionFullscreenToggle v-model="sessionFullscreen" :escape-blocked="moreOpen" />
          <button ref="moreTrigger" class="session-more-trigger" type="button" :aria-label="t('workspace.more_session_actions')" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></svg>
          </button>
          <ActionList v-if="moreOpen" :anchor="moreTrigger" :width="248" :title="t('workspace.more_session_actions')" @close="moreOpen=false">
            <button v-if="isCreator && session" class="action-item" type="button" @click="togglePaused(); moreOpen=false">{{ session.state === 'paused' ? t('workspace.resume') : t('workspace.pause') }}</button>
            <button class="action-item" type="button" @click="copySessionID"><span aria-live="polite">{{ copyLabel }}</span><small>{{ sessionID.slice(0, 8) }}</small></button>
          </ActionList>
        </div>
      </header>
      <div v-if="task" class="task-strip"><button @click="showTask = true">{{ task.title }}</button><span>{{ ({open:t('team.task_state.open'),in_progress:t('team.task_state.in_progress'),completed:t('team.task_state.completed'),archived:t('team.task_filter.archived'),deleted:t('workspace.deleted')})[task.state] }}</span></div>
      <div class="people-strip">
        <div class="participant-avatars"><span v-for="member in members.filter(item => session?.participants.some(participant => participant.user_id === item.user_id && participant.state === 'active'))" :key="member.id">{{ member.display_label.slice(0,1) }}</span></div>
        <button @click="showParticipants = !showParticipants; showContext = false; showRun = false">{{ t('workspace.participants_count', {count:session?.participants.filter(item => item.state === 'active').length || 0}) }}</button>
        <span class="strip-divider"></span><button v-for="binding in session?.agent_bindings.filter(item => item.state === 'active')" :key="binding.id" class="agent-chip" @click="showParticipants = true; showContext = false; showRun = false"><i :class="{online:binding.availability === 'online'}"></i><template v-if="binding.role"><TeamRoleAvatar :avatar="binding.role.avatar"/> {{binding.role.name}}</template><template v-else-if="binding.owner_user_id === implicitAgentOwnerID">{{ agentLabel(binding.offer_id) }}</template><template v-else>{{ teamProviderLabel(binding.provider) }} · {{ members.find(member => member.user_id === binding.owner_user_id)?.display_label || t('team.member') }}</template></button>
        <span class="strip-divider"></span>
          <button v-if="autorunEnabled || latestRun" type="button" :class="{ active: showRun }" @click="showRun = !showRun; showContext = false; showParticipants = false"> {{ t('workspace.autorun') }} </button>
          <button type="button" :class="{ active: showParticipants }" @click="showParticipants = !showParticipants; showContext = false; showRun = false"> {{ t('workspace.my_agents') }} </button>
      </div>
      <div v-if="returnNotice" class="return-notice"> {{ t('workspace.returned_shared_session') }} </div>
      <div v-if="error || directoryError" class="error-banner" role="status">{{ error || directoryError }}</div>
      <section ref="messagesElement" class="messages" @scroll="saveReadingPosition"
        @wheel.passive="noteReadingGesture" @touchmove.passive="noteReadingGesture" @pointerdown.self="noteReadingGesture"
        @keydown="noteReadingGesture">
        <div v-if="loading && !events.length" class="empty"> {{ t('workspace.loading_collaboration') }} </div>
        <div v-else-if="!events.length && !interactions.items.value.length && !interactions.sharedApprovals.value.length" class="empty"><strong> {{ t('workspace.start_team_discussion') }} </strong><span> {{ t('workspace.team_discussion_hint') }} </span></div>
        <article v-for="event in displayEvents" :id="`team-event-${event.id}`" :key="event.id" :class="['event', event.kind, { 'own-message': event.kind === 'member_message' && event.author_user_id === currentUserID }]">
          <TeamRoleAvatar v-if="event.kind==='agent_message' && event.author_role" :avatar="event.author_role.avatar"/>
          <span v-else-if="event.kind === 'member_message' || event.kind === 'agent_message'" :class="['message-avatar',{agent:event.kind === 'agent_message'}]">{{ authorLabel(event).slice(0,1) }}</span>
          <div class="event-body">
          <div class="event-meta">
            <span>{{ authorLabel(event) }}</span><time :datetime="event.completedAt || event.shownAt">{{ event.kind === 'agent_message' ? t(event.completedAt ? 'workspace.reply_completed' : 'workspace.last_output') : t('workspace.sent_at') }} {{ formatTime(event.completedAt || event.shownAt) }}</time>
            <time v-if="timeline.latestReplyByPrompt.has(event.id)" :datetime="timeline.latestReplyByPrompt.get(event.id)">{{ t('workspace.reply_completed') }} {{ formatTime(timeline.latestReplyByPrompt.get(event.id)!) }}</time>
          </div>
          <button v-if="event.reference" type="button" class="reference" @click="scrollToEvent(event.reference.event_id)">{{ referenceLabel(event.reference.event_id) }}</button>
          <MessageUser v-if="event.kind === 'member_message'" :content="event.content" />
          <MessageAgent v-else-if="event.kind === 'agent_message'" :content="event.content" :agent-type="agentProvider(event.author_offer_id)" />
          <div v-else-if="event.content !== 'waiting_owner' || (!placement.byAnchor.has(event.id) && !approvalsByEvent.get(event.id)?.every(settled))" class="system-event" :class="{'active-activity':event.active}"><strong>{{ kindLabel(event.kind) }}</strong><span><template v-if="event.kind === 'status' && event.author_offer_id">{{ authorLabel(event) }} · </template>{{ event.noFinalText ? t('workspace.no_final_text') : event.kind === 'status' ? (event.active === false ? t('workspace.activity_' + event.content) : statusLabel(event.content)) : teamSystemEventText(event) }}<template v-if="event.activityOutcome"> · {{ statusLabel(event.activityOutcome) }}</template></span><template v-if="event.kind === 'status'"><span v-if="event.occurrences > 1" class="status-count"> ×{{ event.occurrences }}</span> <time :datetime="event.shownAt">{{ formatTime(event.shownAt) }}</time></template></div>
          <div v-for="call in callsByEvent.get(event.id) ?? []" :key="call.id" :class="['call-status', call.state]" role="status">
            <span>{{ agentLabel(call.offer_id) }} · {{ callLabel(call) }}</span>
            <small v-if="call.state === 'uncertain'"> {{ t('workspace.call_result_unknown') }} </small>
            <RouterLink v-if="call.native_session_id" :to="nativeSessionRoute(call.native_session_id)"> {{ t('workspace.open_own_native_session') }} </RouterLink>
          </div>
          <TeamCallApprovalCard v-for="bundle in placement.byAnchor.get(event.id)" :key="bundle.call" :cards="bundle.cards"
            :policy="interactions.policies.value.find(p=>p.call_id===bundle.call)" :connected="interactions.connected.value"
            :stale="interactions.stale.value" :busy="interactions.busy.value" :native-route="nativeSessionRoute"
            @act="interactions.act" @batch="interactions.batch(bundle.call,$event)" @policy="interactions.setPolicy" />
          <TeamApprovalList :cards="approvalsByEvent.get(event.id) ?? []" :native-route="nativeSessionRoute" :stale="interactions.stale.value"
            :connected="interactions.connected.value" :busy="interactions.busy.value" @act="interactions.act" />
          <TeamSessionDeliveryCard v-for="card in deliveriesByEvent.get(event.id) || []" :key="card.task_id" :item="card" :cached="deliveryCards.cached.value" :reviewer="deliveryReviewer(card.reviewer_user_id)" @open="deliveryTaskID=$event" />
          <small v-if="event.author_user_id===currentUserID && event.kind==='member_message'">已发送</small>
          <div v-if="event.kind === 'member_message' || event.kind === 'agent_message'" class="event-actions">
            <span v-if="event.target_mode">{{ targetLabel(event) }}</span>
            <button v-if="event.context_version" class="context-receipt" @click="openContextVersion(event.context_version)">Context v{{ event.context_version }}</button>
            <button v-if="session?.group_assignments && event.kind==='agent_message'" class="post-assignment" @click="groupSource=event">方案与分工</button>
            <button v-if="event.author_role && event.kind==='agent_message' && !readOnlyReason && !draft && eligiblePeers.some(b=>b.offer_id===event.author_offer_id)" @click="followRole(event)">{{ t('roles.follow') }}</button>
            <button type="button" :aria-label="t('workspace.message_actions')" @click="messageActions=event">···</button>
          </div>
          </div>
        </article>
        <p v-if="deliveryCards.error.value" role="status">{{ deliveryCards.error.value }}</p>
        <TeamSessionDeliveryCard v-for="card in unanchoredDeliveries" :key="card.task_id" :item="card" :cached="deliveryCards.cached.value" :reviewer="deliveryReviewer(card.reviewer_user_id)" @open="deliveryTaskID=$event" />
        <button v-if="deliveryCards.more.value" class="btn" :disabled="deliveryCards.loading.value" @click="deliveryCards.loadMore()">更多任务交付</button>
        <article v-for="pending in pendingMessages" :key="pending.request_id" class="event member_message own-message"><div class="event-body"><strong>我</strong> <time :datetime="pending.created_at">{{ formatTime(pending.created_at) }}</time><MessageUser :content="pending.content" /><small role="status">{{ ({queued:'待发送',sending:'发送中',failed:'发送失败',unknown:'结果未知'})[pending.state] }}</small><button v-if="pending.state==='failed'" type="button" @click="retryMessage(pending.request_id)">重试</button><button v-if="pending.state==='failed' && pending.target_mode==='readonly_offer'" type="button" @click="cancelFailedQuestion(pending.request_id)">{{ t('workspace.cancel_pending_question') }}</button><button v-if="pending.state==='unknown'" type="button" @click="reconcileMessage(pending.request_id)">核对结果</button></div></article>
        <TeamCallApprovalCard v-for="bundle in placement.byAnchor.get(null)" :key="bundle.call" :cards="bundle.cards"
            :policy="interactions.policies.value.find(p=>p.call_id===bundle.call)" :connected="interactions.connected.value"
            :stale="interactions.stale.value" :busy="interactions.busy.value" :native-route="nativeSessionRoute"
            @act="interactions.act" @batch="interactions.batch(bundle.call,$event)" @policy="interactions.setPolicy" />
          <TeamApprovalList :cards="approvalsByEvent.get(null) ?? []" :native-route="nativeSessionRoute" :stale="interactions.stale.value"
            :connected="interactions.connected.value" :busy="interactions.busy.value" @act="interactions.act" />
        <p v-if="interactions.stale.value && !interactions.items.value.length && !interactions.sharedApprovals.value.length" role="status">{{ t('workspace.approval_refresh_pending') }}</p>
        <div v-if="interactions.more.value" class="approval-history-footer">
          <button type="button" :disabled="interactions.loadingMore.value" :aria-busy="interactions.loadingMore.value" @click="interactions.loadMore">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>
            {{ t(interactions.loadingMore.value ? 'workspace.approval_loading' : 'workspace.approval_more') }}
          </button>
        </div>
        <p v-if="interactions.feedback.value" role="status">{{ interactions.feedback.value }}</p>
        <p v-if="interactions.error.value" role="alert">{{ interactions.error.value }}</p>
      </section>
      <button v-if="newMessageCount" type="button" class="new-team-messages" @click="scrollToBottom();newMessageCount=0;markRead()">{{ newMessageCount }} 条新消息 ↓</button>

      <footer ref="composerElement" class="composer-shell">
        <div class="composer-container">
        <TeamQuotaControls v-if="session" :key="sessionID+':'+currentUserID" :user="currentUserID"
          :session="sessionID" :team="teams.find(t=>t.id===teamID)" :offers="offers" :calls="calls || []"
          :writable="session.current_user_role!=='viewer' && !accessRevoked" :agent-label="agentLabel"
          :room="session" :can-join="isCreator" :roles-enabled="teamAccess.capabilities.value?.agent_roles_v1"
          @refresh="refreshRoster" @cancelled="refreshCalls">
          <TeamRunningAgents v-if="runningAgents.length" :agents="runningAgents" />
        </TeamQuotaControls>
        <div v-if="peerRun" class="peer-strip" role="status">
          <strong>{{peerRun.state==='paused'?t('roles.paused'):peerRun.state==='blocked'?t('roles.blocked'):peerRun.calls_used<3?t('roles.independent'):peerRun.calls_used<5?t('roles.review'):t('roles.summary')}} · {{peerRun.calls_used}}/5</strong>
          <template v-if="isCreator && !peerRun.stop_requested">
            <button v-if="peerRun.state==='paused'" :disabled="runBusy" @click="resumePeer">{{ t('roles.resume') }}</button>
            <button v-else-if="peerRun.state!=='blocked'" :disabled="runBusy" @click="controlRun('pause')">{{ t('roles.pause') }}</button>
            <button :disabled="runBusy" @click="stopPeer">{{ t('roles.stop') }}</button>
          </template>
          <span v-else-if="peerRun.stop_requested">{{ t('roles.stopping') }}</span>
        </div>
        <div v-else-if="readyReview && !draft && !readOnlyReason" class="peer-strip">
          <strong>{{ t('roles.answered') }}</strong><button @click="draftPeerReview(readyReview)">{{ t('roles.both') }}</button>
        </div>
        <div class="textarea-resize-handle" role="separator" :aria-label="t('workspace.resize_composer')" aria-orientation="horizontal" @pointerdown="beginResize"></div>
        <div v-if="referenceID" class="reply-preview">
          <span v-if="referenceEvent">{{ authorLabel(referenceEvent) }} · {{ referenceEvent.content.slice(0,160) }}</span>
          <span v-else>{{ t('workspace.reference_unavailable') }}</span>
          <button type="button" @click="referenceID = null">×</button>
        </div>
        <div class="composer-row">
          <TeamAgentTargetPicker v-model="mentions" v-model:text="draft" :height="textareaHeight" :disabled="!!readOnlyReason || sending" :placeholder="readOnlyReason || t('workspace.team_composer_placeholder')"
            :bindings="session?.agent_bindings ?? []" :agent-label="agentLabel" :members="members" :participant-ids="session?.participants.filter(p=>p.state==='active').map(p=>p.user_id) ?? []" @send="send" />
        </div>
        <div class="composer-controls"><button type="button" class="composer-tool" v-if="isCreator && teamAccess.capabilities.value?.peer_review_v1 && !peerRun" :disabled="!!readOnlyReason || eligiblePeers.length<2" @click="openPeer">{{ t('roles.discuss') }}</button><button type="button" class="composer-tool" :disabled="!!readOnlyReason||!session?.agent_bindings.some(b=>b.availability==='online')" @click="openTaskDraft()">分派任务</button><span class="composer-context">Context v{{ session?.current_context_version || 0 }}</span><button class="materials-button" @click="historyContext = null; showContext = true; showParticipants = false; showRun = false"> {{ t('workspace.materials') }} </button>
          <button type="button" class="send-button" :disabled="!canSend || !draft.trim() || !!targetUnavailableReason" data-testid="team-session-send" @click="send">{{ sending ? '…' : '↑' }}</button>
        </div>
        </div>
        <div class="composer-footnote">
        <p v-if="budgetWarning" role="status" class="composer-status composer-problem">{{ budgetWarning }}</p>
        <p v-if="readOnlyReason" role="status" class="composer-status composer-problem">{{ readOnlyReason }}</p>
        <p v-else-if="targetUnavailableReason" role="status" class="composer-status composer-problem">{{ targetUnavailableReason }}</p>
        <p v-else class="composer-status">{{ target.mode === 'discussion' ? t(!mentions.length && session?.auto_reply && !budgetExhausted ? 'team.reply_auto_hint' : 'workspace.discussion_only_hint') : t('workspace.agent_context_hint') }}</p>
        </div>
      </footer>
    </main>

    <TeamOverlay v-if="messageActions" actions :title="t('workspace.message_actions')" @close="messageActions=null">
      <div class="post-options">
        <button class="action-item" v-if="session?.group_assignments && messageActions.kind==='member_message'" @click="groupSource=messageActions;messageActions=null">方案与分工</button>
        <button class="action-item" v-if="messageActions.kind==='agent_message' && !readOnlyReason" @click="openTaskDraft(messageActions);messageActions=null">{{ t('workspace.draft_task') }}</button>
        <button class="action-item" v-if="messageActions.target_mode==='readonly_offer' && messageActions.target_offer_ids.length>1 && !readOnlyReason" :disabled="!!draft || sending" @click="draftPeerReview(messageActions)">{{ t('workspace.peer_review') }}</button>
        <button class="action-item" @click="referenceID=messageActions.id;messageActions=null">{{ t('workspace.references') }}</button>
      </div>
    </TeamOverlay>
    <TeamGroupAssignment v-if="session && groupSource" :key="groupSource.id" :source="groupSource" :session="session" :members="members" :events="events" :actor="currentUserID" :can-edit="!readOnlyReason" @close="groupSource=null" @task="groupSource=null;deliveryTaskID=$event"/>
    <TeamTaskAssignPanel v-if="assignTaskOpen&&session" :session="session" :members="members" :current-user-id="currentUserID" :source="taskSource" @close="assignTaskOpen=false;taskSource=null" @sent="sentTask" @assigned="assignedDelivery" />
    <TeamOverlay v-if="deliveryTaskID" title="交付与验收" @close="deliveryTaskID=''">
      <TeamTaskDeliveryPanel :key="deliveryTaskID" :task-id="deliveryTaskID" :current-user-id="currentUserID" :members="members" @changed="deliveryCards.refresh()" />
    </TeamOverlay>
    <TeamOverlay actions v-if="showTask && task" :title="t('team.tab.tasks')" drawer @close="showTask = false"><h2>{{ task.title }}</h2><p style="white-space:pre-wrap;line-height:1.8;font-size:12px;color:var(--fg-secondary)">{{ task.background }}</p></TeamOverlay>
    <TeamContextPanel v-if="showContext && session" :context="historyContext || context" :read-only="!!historyContext || session.current_user_role === 'viewer' || teamAccess.capabilities.value?.writes_enabled !== true" :session="session" :current-user-id="currentUserID" @saved="context = $event" @close="showContext = false; historyContext = null" />
    <TeamSessionParticipants :agent-config-enabled="teamAccess.capabilities.value?.agent_config_v2===true" v-if="showParticipants && session" :session="session" :members="members" :offers="offers" :writes-enabled="teamAccess.capabilities.value?.writes_enabled === true && session.current_user_role!=='viewer'" :current-user-id="currentUserID" @updated="session = $event" @close="showParticipants = false" />
    <Teleport to="body">
      <TeamOverlay v-if="peerOpen" :title="t('roles.discuss')" @close="peerOpen=false">
        <div class="peer-editor">
          <label>{{ t('roles.topic') }}<textarea v-model="peerTopic" maxlength="1200" rows="3" :placeholder="t('roles.question')"/></label>
          <template v-if="eligiblePeers.length>2">
            {{ t('roles.choose') }}
            <label v-for="b in eligiblePeers" :key="b.id"><input type="checkbox" v-model="pair" :value="b.offer_id" :disabled="pair.length>=2&&!pair.includes(b.offer_id)"> {{agentLabel(b.offer_id)}}</label>
          </template>
          <strong>{{ t('roles.participants') }} · {{pair.length}}　{{ t('roles.pick') }}</strong>
          <button v-for="b in eligiblePeers.filter(b=>pair.includes(b.offer_id))" :key="b.id" :aria-pressed="chair===b.offer_id" @click="chair=b.offer_id">
            <TeamRoleAvatar :avatar="b.role?.avatar||'layers'"/> {{ agentLabel(b.offer_id) }}
            <small>Codex · {{offers.find(o=>o.id===b.offer_id)?.host_display_name||b.daemon_id}}</small>
            <span v-if="chair===b.offer_id">{{ t('roles.chair') }} ✓</span>
          </button>
          <strong>{{ t('roles.phases') }}</strong>
          <small>{{ t('roles.budget') }}</small>
          <p v-if="runError" role="alert">{{runError}}</p>
        </div>
        <template #footer><button class="role-action" @click="peerOpen=false">{{ t('roles.cancel') }}</button><button class="role-action primary" :disabled="runBusy||!peerTopic.trim()||pair.length!==2||!pair.includes(chair)" @click="startPeer">{{ t('roles.start') }}</button></template>
      </TeamOverlay>
    </Teleport>
    <TeamRunPanel
      v-if="showRun && session"
      :session="session"
      :run="latestRun"
      :context="runContext"
      :current-context="context"
      :task="task"
      :members="members"
      :current-user-id="currentUserID"
      :autorun-enabled="autorunEnabled && teamAccess.capabilities.value?.discussions_v2 === true"
      :busy="runBusy"
      :error="runError"
      @close="showRun = false"
      @start="createRun"
      @control="controlRun"
      @supplement="supplementRunInput"
      @suggest-pause="suggestRunPause"
      @withdraw-agent="withdrawAgent"
    />
  </div>
</template>

<script setup lang="ts">
import { useSessionIdCopy } from '../composables/useSessionIdCopy'
import ActionList from '../components/ActionList.vue'
import TeamTaskAssignPanel from '../components/team/TeamTaskAssignPanel.vue'
import TeamQuotaControls from '../components/team/TeamQuotaControls.vue'
import TeamRoleAvatar from '../components/team/TeamRoleAvatar.vue'
import TeamRunningAgents from '../components/team/TeamRunningAgents.vue'
import TeamCallApprovalCard from '../components/team/TeamCallApprovalCard.vue'
import TeamApprovalList from '../components/team/TeamApprovalList.vue'
import { ownerWaitSettled, settled, type ApprovalCard } from '../utils/teamApprovalGroups'
import {useTeamInteractions} from '../composables/useTeamInteractions'

import { teamProviderLabel } from '../utils/teamProvider'
import { useLocale } from "../composables/useLocale"
const { t } = useLocale()
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import MessageAgent from '../components/messages/MessageAgent.vue'
import MessageUser from '../components/messages/MessageUser.vue'
import '../assets/session-reading-layout.css'
import { useVisualViewport } from '../composables/useVisualViewport'
import SessionFullscreenToggle from '../components/session/SessionFullscreenToggle.vue'
import TeamSessionBrowser from '../components/session/TeamSessionBrowser.vue'
import PersonalSessionBrowser from '../components/session/PersonalSessionBrowser.vue'
import { teamSystemEventText } from '../utils/teamEventPresentation'
import TeamSessionDeliveryCard from '../components/team/TeamSessionDeliveryCard.vue'
import TeamTaskDeliveryPanel from '../components/team/TeamTaskDeliveryPanel.vue'
import { useSessionDeliveries } from '../composables/useSessionDeliveries'
import type { SessionDeliveryCard } from '../types/teamDelivery'
import TeamGroupAssignment from '../components/team/TeamGroupAssignment.vue'
import TeamOverlay from '../components/team/TeamOverlay.vue'
import { createTeamTimeline, teamActivityLabels } from '../utils/teamTimeline'
import { teamMentionTarget, type TeamMention } from '../utils/teamMentions'
import TeamAgentTargetPicker from '../components/team/TeamAgentTargetPicker.vue'
import TeamContextPanel from '../components/team/TeamContextPanel.vue'
import TeamSessionParticipants from '../components/team/TeamSessionParticipants.vue'
import TeamRunPanel from '../components/team/TeamRunPanel.vue'
import { useTeamAccess } from '../composables/useTeamAccess'
import { useAuth } from '../composables/useAuth'
import { getScopedReadingPosition, setScopedReadingPosition, type SessionScope } from '../composables/useScopedSessionState'
import { useTeamSession } from '../composables/useTeamSession'
import { getTeamContext, listTeamAgentOffers, listTeamMembers, listTeams, updateTeamSession } from '../services/teamClient'
import { isTeamProvider } from '../types/team'
import type { TeamSession, TeamContextSnapshot, TeamCallSummary, TeamAgentOffer, TeamEvent, TeamMember, TeamProvider, TeamSummary } from '../types/team'

useVisualViewport()
const sessionFullscreen = ref(false)
const route = useRoute(), { user } = useAuth(), teamAccess=useTeamAccess()
const teamID = computed(() => String(route.params.teamId ?? '')), sessionID = computed(() => String(route.params.id ?? ''))
const scope = computed<SessionScope>(() => ({ type: 'team', teamId: teamID.value }))
const browseScope = ref<SessionScope>({type:'team',teamId:teamID.value})
const moreTrigger = ref<HTMLButtonElement | null>(null)
const assignTaskOpen=ref(false)
const messageActions=ref<TeamEvent|null>(null)
const groupSource=ref<TeamEvent|null>(null)
const taskSource=ref<TeamEvent|null>(null)
function openTaskDraft(event?:TeamEvent) {
  taskSource.value=event ?? null
  assignTaskOpen.value=true
}
const outsideBrowse = ref(false), moreOpen = ref(false), showTask = ref(false)
const teamBrowser = ref<InstanceType<typeof TeamSessionBrowser>|null>(null)
function revealCurrent(){browseScope.value={type:'team',teamId:teamID.value};outsideBrowse.value=false;void nextTick(()=>teamBrowser.value?.revealCurrent())}
const { copiedId, copyId } = useSessionIdCopy(sessionID, () => { error.value = t('workspace.copy_failed') })
const copied = computed(() => copiedId.value === sessionID.value)
const copyLabel = computed(() => t(copied.value ? 'common.copied' : 'session.actions.copy_id'))
function copySessionID() { return copyId(sessionID.value) }
const {
  reloadSession,refreshCalls,pendingMessages,cancelFailedQuestion,retryMessage,reconcileMessage,markRead,
  session, events, calls, context, runContext, latestRun, task, draft, mentions, referenceID, loading, sending, idlePolling, accessRevoked, runBusy, error, runError,
  autorunEnabled, readOnlyReason, canSend, sendMessage, createRun, controlRun, supplementRunInput,
  suggestRunPause, withdrawAgent,
} = useTeamSession(teamID, sessionID)
const interactions = useTeamInteractions(sessionID, computed(() =>
  teamAccess.capabilities.value?.private_interactions_v2 === true &&
  session.value?.id === sessionID.value && session.value.team_id === teamID.value &&
  session.value.participants.some(participant => participant.user_id === user.value?.id && participant.state === 'active')), idlePolling)
const deliveryTaskID=ref('')
const deliveryCards=useSessionDeliveries(sessionID,teamID,idlePolling)
function assignedDelivery(id:string){deliveryTaskID.value=id;void deliveryCards.refresh()}
watch(sessionID,()=>{deliveryTaskID.value=''; moreOpen.value=false})
watch(()=>deliveryCards.available.value,available=>{if(!available&&!deliveryCards.loading.value)deliveryTaskID.value=''})
function deliveryReviewer(id:number){return members.value.find(m=>m.user_id===Number(id))?.display_label || `成员 ${id}`}
const deliveriesByEvent = computed(() => {
  const map = new Map<string | null, SessionDeliveryCard[]>()
  if (!deliveryCards.items.value.length) return map
  const firstReply = new Map<string, string>()
  for (const event of displayEvents.value) {
    if (event.kind === 'agent_message' && event.call_id && !firstReply.has(event.call_id)) firstReply.set(event.call_id, event.id)
  }
  for (const card of deliveryCards.items.value) {
    const source = (card.source_call_id && firstReply.get(card.source_call_id)) || card.event_id
    const anchor = source && visibleById.value.has(source) ? source : null
    const group = map.get(anchor)
    if (group) group.push(card)
    else map.set(anchor, [card])
  }
  return map
})
const unanchoredDeliveries = computed(() => deliveriesByEvent.value.get(null) ?? [])
function sentTask(event: TeamEvent) {
  if (event.team_session_id === sessionID.value && !events.value.some(e => e.id === event.id)) {
    events.value = events.value.concat(event).sort((a,b) => a.event_seq - b.event_seq)
  }
}
function applyBrowserUpdate(updated: TeamSession) {
  if (updated.id === sessionID.value && updated.team_id === teamID.value) session.value = updated
}
const historyContext = ref<TeamContextSnapshot|null>(null)
let historyGeneration = 0
async function openContextVersion(version:number) {
  const generation=++historyGeneration
  try {const snapshot=await getTeamContext(sessionID.value,version);if(generation!==historyGeneration)return;if(!snapshot)throw new Error('Context unavailable');historyContext.value=snapshot;showContext.value=true;showRun.value=false;showParticipants.value=false}
  catch(failure) {if(generation===historyGeneration)error.value=failure instanceof Error?failure.message:'Context unavailable'}
}
const teams = ref<TeamSummary[]>([]), members = ref<TeamMember[]>([]), offers = ref<TeamAgentOffer[]>([])
const daemonID = ref(''), provider = ref<'' | TeamProvider>(''), showContext = ref(false), showParticipants = ref(false), showRun = ref(false)
const composerElement=ref<HTMLElement|null>(null),composerHeight=ref(190),textareaHeight=ref(64)
let composerObserver:ResizeObserver|null=null,resizeCleanup:(()=>void)|null=null
function beginResize(event:PointerEvent){event.preventDefault();resizeCleanup?.();const start=event.clientY,height=textareaHeight.value;const move=(next:PointerEvent)=>{textareaHeight.value=Math.max(64,Math.min(400,height+start-next.clientY))};const finish=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',finish);resizeCleanup=null};resizeCleanup=finish;window.addEventListener('pointermove',move);window.addEventListener('pointerup',finish,{once:true})}
onMounted(()=>{if(typeof ResizeObserver!=='undefined'&&composerElement.value){composerObserver=new ResizeObserver(()=>{composerHeight.value=composerElement.value?.offsetHeight??190});composerObserver.observe(composerElement.value)}})
onBeforeUnmount(()=>{composerObserver?.disconnect();resizeCleanup?.()})
const referenceEvent = computed(() => referenceID.value
  ? events.value.find(event => event.id === referenceID.value) : undefined)
const remainingRounds = computed(() => (session.value?.round_budget ?? Infinity) - (session.value?.rounds_used ?? 0))
const budgetExhausted = computed(() => remainingRounds.value <= 0)
const budgetWarning = computed(() => {
  const total = session.value?.round_budget
  if (!total || remainingRounds.value > Math.ceil(total / 5)) return ''
  return budgetExhausted.value ? t('team.round_spent') : t('team.round_left', {left:remainingRounds.value,total})
})
const target = computed(() => teamMentionTarget(mentions.value))
const messagesElement = ref<HTMLElement | null>(null)
const targetUnavailableReason = computed(() => {
  if (referenceID.value && !referenceEvent.value) return t('workspace.reference_unavailable')
  if (target.value.mode === 'discussion') return ''
  if (budgetExhausted.value) return t('team.round_spent')
  const callable = session.value?.agent_bindings.filter(binding => binding.state === 'active' && binding.availability === 'online') ?? []
  if (!callable.length) return t('workspace.no_callable_agents')
  if (target.value.mode === 'readonly_offer' && target.value.offerIDs.some(id => !callable.some(b => b.offer_id === id && b.read_only_question))) return t('workspace.readonly_unavailable')
  if (target.value.mode === 'offers' && (!target.value.offerIDs.length || target.value.offerIDs.some(id => !callable.some(binding => binding.offer_id === id)))) return t('workspace.choose_callable_agent')
  return ''
})
const currentUserID = computed(() => user.value?.id ?? 0), isCreator = computed(() => session.value?.creator_user_id === currentUserID.value && session.value?.current_user_role !== 'viewer' && teamAccess.capabilities.value?.writes_enabled === true)
const implicitAgentOwnerID = computed(() => {
  const group = session.value
  if (!group || group.creator_user_id !== user.value?.id) return null
  const active = group.agent_bindings.filter(binding => binding.state === 'active')
  return active.length && active.every(binding => binding.owner_user_id === group.creator_user_id)
    ? group.creator_user_id : null
})
// Keep immutable source events for references and cursors; only coalesce display.
const approvalCards = computed<ApprovalCard[]>(() => [
  ...interactions.items.value.map(owner => ({owner})),
  ...interactions.sharedApprovals.value.map(shared => ({shared})),
])
const pendingWaits = computed(() => new Set(approvalCards.value.flatMap(card => {
  const id = (card.owner ?? card.shared!).event_id
  return id && !settled(card) && !unified(card) ? [id] : []
})))
const projectTimeline = createTeamTimeline()
const timeline = computed(() => projectTimeline(events.value, calls?.value, pendingWaits.value))
const runningAgents = computed(() => (session.value?.agent_bindings ?? []).flatMap(binding => {
  const call = binding.active_call
  if (!call || timeline.value.terminal.has(call.id)) return []
  const event = timeline.value.latest.get(call.id)
  const activity = event?.kind === 'status' && teamActivityLabels.get(event.content)
  const waiting = event?.kind === 'status' && event.content === 'waiting_owner'
    ? !ownerWaitSettled(approvalCards.value, call.id, event.id)
    : call.waiting_owner
  const label = activity || (event?.kind === 'agent_message' ? 'session.reply_streaming'
    : waiting ? 'workspace.waiting_agent_owner' : 'session.tool_group_running')
  return [{ id: call.id, name: agentLabel(binding.offer_id), status: t(label), start: Date.parse(call.accepted_at ?? '') }]
}))
const displayEvents = computed(() => timeline.value.rows)
const visibleById = computed(() => new Map(displayEvents.value.map(row => [row.id, row])))
const callsByEvent = computed(() => {
  const byEvent = new Map<string, TeamCallSummary[]>()
  for (const call of calls?.value ?? []) byEvent.set(call.event_id, [...(byEvent.get(call.event_id) ?? []), call])
  return byEvent
})
function unified(card: ApprovalCard) {
  const item=card.owner ?? card.shared!
  return interactions.grouped.value && item.provider==='claude-code' && item.call_id && (!card.owner || card.owner.kind==='approval')
}
const placement = computed(() => {
  const groups = new Map<string | null, ApprovalCard[]>()
  const byAnchor = new Map<string | null, Array<{call: string; cards: ApprovalCard[]}>>()
  if (!approvalCards.value.length && !interactions.policies.value.length) return { groups, byAnchor }
  const raw = new Map(events.value.map(event => [event.id, event]))
  const anchorByCall = new Map<string, string>()
  for (const call of calls?.value ?? []) {
    const source = timeline.value.anchorById.get(call.event_id)
    if (source) anchorByCall.set(call.id, source)
  }
  for (const event of displayEvents.value) {
    if (event.kind === 'status' && event.content === 'waiting_owner' && event.call_id) {
      anchorByCall.set(event.call_id, event.id)
    }
  }
  const bundles = new Map<string,{call:string;cards:ApprovalCard[];anchor:string|null}>()
  const ordered = approvalCards.value.map(card => {
    const item = card.owner ?? card.shared!
    const event = item.event_id && raw.get(item.event_id)
    const time = Date.parse((event && event.created_at) || item.created_at || '')
    return {card, item, time: Number.isFinite(time) ? time : 0, seq: (event && event.event_seq) || 0}
  }).sort((a,b) => a.time - b.time || a.seq - b.seq)
  for (const {card, item} of ordered) {
    const anchor = (item.event_id ? timeline.value.anchorById.get(item.event_id) : item.call_id && anchorByCall.get(item.call_id)) || null
    if (unified(card) && item.call_id) {
      const bundle=bundles.get(item.call_id) ?? {call:item.call_id,cards:[] as ApprovalCard[],anchor:anchorByCall.get(item.call_id) ?? anchor}
      bundle.cards.push(card)
      bundles.set(item.call_id,bundle)
      continue
    }
    const group = groups.get(anchor)
    if (group) group.push(card)
    else groups.set(anchor, [card])
  }
  for (const p of interactions.policies.value) {
    if (!bundles.has(p.call_id)) bundles.set(p.call_id,{call:p.call_id,cards:[],anchor:anchorByCall.get(p.call_id) ?? null})
  }
  for (const bundle of bundles.values()) {
    const list=byAnchor.get(bundle.anchor) ?? []
    list.push(bundle); byAnchor.set(bundle.anchor,list)
  }
  return {groups,byAnchor}
})
const approvalsByEvent=computed(()=>placement.value.groups)
function callLabel(call: TeamCallSummary): string {
  if(call.state==='cancelled')return t('quota.cancelled')
  if(call.state==='pending'&&call.queue_reason)return t('quota.'+call.queue_reason)
  if (call.state === 'failed' && call.outcome === 'start_fail') return t('workspace.call_start_failed')
  if (call.state === 'failed' && call.outcome === 'codex_project_skills_invalid') return t('workspace.call_skills_invalid')
  if (call.state === 'failed' && call.outcome === 'memory_adapter_unsupported') return t('workspace.shared_memory_unsupported')
  if (call.outcome === 'waiting_owner' && ['accepted', 'dispatched'].includes(call.state)) return t('workspace.waiting_agent_owner')
  return ({ pending: t('workspace.call_pending'), dispatched: t('workspace.call_dispatched'), accepted: t('session.tool_group_running'), completed: t('team.task_state.completed'), failed: t('session.execution_failed'), blocked: t('workspace.call_blocked'), uncertain: t('attention.state_unknown') })[call.state]
}
function nativeSessionRoute(nativeID: string) {
  return { path: `/session/${encodeURIComponent(nativeID)}`, query: { team: teamID.value, return_team_session: sessionID.value } }
}
const returnNotice = computed(() => route.query.from_native === '1')
const listLink = computed(() => ({ name: 'team-sessions', params: { teamId: browseScope.value.type === 'team' ? browseScope.value.teamId || teamID.value : teamID.value }, query: browseScope.value.type === 'personal' ? { scope:'personal' } : {} }))
let listGeneration = 0
let restoredSessionID = ''

function stateLabel(state: string): string { return ({ active: t('workspace.chat_label'), paused: t('team.session_state.paused'), ended: t('team.session_state.ended'), archived: t('team.task_filter.archived') } as Record<string,string>)[state] ?? state }
function statusLabel(status: string): string {
  const activity = teamActivityLabels.get(status)
  if (activity) return t(activity)
  return ({ waiting_owner: t('workspace.waiting_agent_owner'), completed: t('team.task_state.completed'), failed: t('session.execution_failed'), interrupted: t('workspace.interrupted'), abandoned: t('workspace.abandoned') } as Record<string, string>)[status] ?? status }
function kindLabel(kind: string): string { return ({ status: t('workspace.agent_status'), context: t('workspace.context_updated'), run: t('workspace.collaboration_run'), system: t('workspace.system_event') } as Record<string,string>)[kind] ?? kind }
const timestampFormat = new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
function formatTime(value: string): string { return Number.isFinite(Date.parse(value)) ? timestampFormat.format(new Date(value)) : '—' }
function authorLabel(event: TeamEvent): string {
  if (event.author_user_id) return members.value.find(member => member.user_id === event.author_user_id)?.display_label ?? t('workspace.member_id', {id:event.author_user_id})
  if (event.author_offer_id) return event.author_role?.name ?? (offers.value.find(o=>o.id===event.author_offer_id)?.role ? teamProviderLabel('codex') : agentLabel(event.author_offer_id))
  return t('hosts.os')
}
function referenceLabel(id: string): string {
  const anchor = timeline.value.anchorById.get(id)
  const original = anchor ? visibleById.value.get(anchor) : undefined
  if (original?.noFinalText) return t('workspace.no_final_text')
  return original ? `${authorLabel(original)} · ${original.content.slice(0,160)}` : t('workspace.reference_unavailable')
}
function agentLabel(offerID: string): string {
  const offer = offers.value.find(item => item.id === offerID)
  const agent = offer ?? session.value?.agent_bindings.find(item => item.offer_id === offerID)
  if (!agent) return 'Agent'
  if(agent.role)return agent.role.name
  const owner = members.value.find(member => member.user_id === agent.owner_user_id)
  const ownerLabel = agent.owner_user_id === implicitAgentOwnerID.value ? null : owner?.display_label || t('workspace.member_id', { id: agent.owner_user_id })
  return [teamProviderLabel(agent.provider), ownerLabel, offer?.host_display_name].filter(Boolean).join(' · ')
}
function agentProvider(offerID: string | null): string { return offers.value.find(offer => offer.id === offerID)?.provider ?? 'agent' }
function targetLabel(event: TeamEvent): string {
  if (event.target_mode === 'readonly_offer') return t('workspace.readonly_question')
  if (event.target_mode === 'discussion') return t('workspace.discussion_only_short')
  if (event.target_mode === 'all') return t('workspace.send_all_agents')
  return t('workspace.target_agents_count', {count:event.target_offer_ids.length})
}
function changeScope(next: SessionScope): void { browseScope.value=next }

const directoryError = ref('')
function retryDirectory() {
  if (directoryError.value) void loadList()
}
async function loadList(): Promise<void> {
  if (accessRevoked.value) return
  const current = ++listGeneration
  try {
    const [nextTeams, nextMembers, nextOffers] = await Promise.all([
      listTeams(), listTeamMembers(teamID.value), listTeamAgentOffers(teamID.value),
    ])
    if (current !== listGeneration) return
    directoryError.value = ''
    teams.value = nextTeams; members.value = nextMembers; offers.value = nextOffers
  } catch (failure) {
    if (current === listGeneration) directoryError.value = failure instanceof Error ? failure.message : t('workspace.session_list_load_failed')
  }
}
async function togglePaused(): Promise<void> {
  if (!session.value || !isCreator.value || !['active', 'paused'].includes(session.value.state)) return
  try { session.value = await updateTeamSession(session.value, { state: session.value.state === 'paused' ? 'active' : 'paused' }) }
  catch (failure) { error.value = failure instanceof Error ? failure.message : t('workspace.state_update_failed') }
}
function refreshRoster(){ void loadList();void reloadSession() }
const peerOpen=ref(false),peerTopic=ref(''),pair=ref<string[]>([]),chair=ref('')
const eligiblePeers=computed(()=>session.value?.agent_bindings.filter(b=>b.role&&b.provider==='codex'&&b.state==='active'&&b.read_only_question&&b.availability==='online')??[])
const peerRun=computed(()=>latestRun.value?.strategy==='peer_review_v1'&&!['completed','failed','cancelled'].includes(latestRun.value.state)?latestRun.value:null)
const readyReview=computed(()=>{
  const q=[...events.value].reverse().find(e=>e.kind==='member_message')
  if(!q||q.target_mode!=='readonly_offer'||q.reference||q.target_offer_ids.length!==2)return
  if(q.target_offer_ids.every(id=>eligiblePeers.value.some(b=>b.offer_id===id&&b.role)&&calls.value?.some(c=>c.event_id===q.id&&c.offer_id===id&&c.state==='completed')))return q
})
watch(sessionID,()=>{peerOpen.value=false;peerTopic.value=''})
function openPeer(){
  pair.value=eligiblePeers.value.slice(0,2).map(b=>b.offer_id)
  chair.value=pair.value[0]??'';peerTopic.value=draft.value.slice(0,1200);peerOpen.value=true
}
let peerRequest='',peerFields=''
async function startPeer(){
  const fields=JSON.stringify([sessionID.value,pair.value,chair.value,peerTopic.value])
  if(fields!==peerFields){peerRequest=crypto.randomUUID();peerFields=fields}
  if(await createRun(chair.value,{mode:'discussion',strategy:'peer_review_v1',topic:peerTopic.value.trim(),participantOfferIDs:pair.value,maxRounds:3,budget:{max_calls:5,max_duration_seconds:900,max_concurrent_calls:1},requestID:peerRequest})){
    peerOpen.value=false;peerFields=''
    if(draft.value===peerTopic.value){draft.value='';mentions.value=[];referenceID.value=null}
  }
}
function stopPeer(){if(window.confirm(t('roles.confirm')))void controlRun('cancel')}
function resumePeer(){
  const extra=window.prompt(t('roles.extra'))
  if(extra!==null)void(extra.trim()?supplementRunInput(extra):controlRun('resume'))
}
function followRole(event:TeamEvent){
  if(!event.author_offer_id)return
  const id=event.author_offer_id,token='@'+agentLabel(id)
  draft.value=token+' ';mentions.value=[{id,kind:'question',token,start:0}];referenceID.value=event.id
  void nextTick(()=>document.querySelector<HTMLTextAreaElement>('[data-testid=team-session-composer]')?.focus())
}
function draftPeerReview(event: TeamEvent) {
  if (draft.value || !session.value) return
  const selected: TeamMention[] = []
  let text = ''
  for (const id of event.target_offer_ids) {
    const token = '@' + (offers.value.find(o=>o.id===id)?.role?'':t('workspace.mention_readonly') + ' · ') + agentLabel(id)
    selected.push({id, kind: 'question', token, start: text.length})
    text += token + ' '
  }
  draft.value = text + t('workspace.peer_prompt')
  mentions.value = selected
  referenceID.value = event.id
  messageActions.value = null
}
async function send(): Promise<void> {
  if (targetUnavailableReason.value) return
  const sent = await sendMessage({ targetMode: !mentions.value.length && session.value?.auto_reply !== undefined ? 'session_default' : target.value.mode, targetOfferIDs: target.value.offerIDs, referenceEventID: referenceID.value })
  if (sent) { mentions.value = []; referenceID.value = null; await nextTick(); scrollToBottom() }
}
function scrollToEvent(eventID: string): void {
  const target = timeline.value.anchorById.get(eventID) ?? eventID
  document.getElementById(`team-event-${target}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }
function scrollToBottom(): void { const element = messagesElement.value; if (element) element.scrollTop = element.scrollHeight }
const atBottom=ref(true),newMessageCount=ref(0)
type ReadingAnchor = { row: Element; offset: number }
let readingAnchor: ReadingAnchor | undefined
let streamWidth = 0
let streamObserver: ResizeObserver | undefined

function visibleAnchor(stream: HTMLElement): ReadingAnchor | undefined {
  const rows = stream.children
  const top = stream.getBoundingClientRect().top
  // The direct children are in visual order, including pending messages and delivery cards.
  let first = 0, end = rows.length
  while (first < end) {
    const middle = Math.floor((first + end) / 2)
    if (rows[middle].getBoundingClientRect().bottom <= top) first = middle + 1
    else end = middle
  }
  const row = rows[first]
  return row && { row, offset: row.getBoundingClientRect().top - top }
}

function alignReadingPosition(stream: HTMLElement) {
  if (atBottom.value) scrollToBottom()
  else if (readingAnchor?.row.parentElement === stream) {
    const rect = readingAnchor.row.getBoundingClientRect()
    const offset = Math.max(readingAnchor.offset, Math.min(0, 24 - rect.height))
    stream.scrollTop += rect.top - stream.getBoundingClientRect().top - offset
    readingAnchor = visibleAnchor(stream)
  }
  streamWidth = stream.clientWidth
}

let readingDuringBackfill = false
function noteReadingGesture(event: Event): void {
  if (!loading.value || !events.value.length) return
  if (event instanceof KeyboardEvent && !['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)) return
  readingDuringBackfill = true
}

function saveReadingPosition() {
  const stream = messagesElement.value
  if (!stream || (streamObserver && streamWidth !== stream.clientWidth)) return
  if (!loading.value) setScopedReadingPosition(scope.value, sessionID.value, stream.scrollTop)
  atBottom.value = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40
  readingAnchor = atBottom.value ? undefined : visibleAnchor(stream)
  if (atBottom.value) {
    newMessageCount.value = 0
    void markRead().catch(() => {})
  }
}

watch(sessionFullscreen, async () => {
  const stream = messagesElement.value
  if (!stream) return
  const room = sessionID.value
  readingAnchor = atBottom.value ? undefined : visibleAnchor(stream)
  await nextTick()
  if (room === sessionID.value && stream === messagesElement.value) alignReadingPosition(stream)
})

onMounted(() => {
  const stream = messagesElement.value
  if (!stream || typeof ResizeObserver === 'undefined') return
  streamWidth = stream.clientWidth
  streamObserver = new ResizeObserver(() => {
    if (streamWidth !== stream.clientWidth) alignReadingPosition(stream)
  })
  streamObserver.observe(stream)
})
onBeforeUnmount(() => streamObserver?.disconnect())
watch([() => events.value.at(-1)?.id, () => displayEvents.value.length], async ([, count], [, previousCount]) => {
  if (loading.value) {
    // As the prefix fills in above the recent tail, keep the visible row (or live edge) in place.
    const room = sessionID.value
    await nextTick()
    if (room === sessionID.value && loading.value && messagesElement.value) alignReadingPosition(messagesElement.value)
    return
  }
  if (atBottom.value) {
    await nextTick()
    scrollToBottom()
    void markRead().catch(() => {})
  } else {
    newMessageCount.value += Math.max(0, count - previousCount)
  }
})
function restoreReadingPosition(): void {
  if (restoredSessionID === sessionID.value || !messagesElement.value || !session.value || loading.value) return
  restoredSessionID = sessionID.value
  if (readingDuringBackfill) {
    const room = sessionID.value
    nextTick(() => {
      if (room === sessionID.value && messagesElement.value) {
        alignReadingPosition(messagesElement.value)
        saveReadingPosition()
      }
    })
    return
  }
  const position = returnNotice.value || route.meta?.fromPersonalSession ? null : getScopedReadingPosition(scope.value, sessionID.value)
  nextTick(() => { if (messagesElement.value) messagesElement.value.scrollTop = position ?? messagesElement.value.scrollHeight })
}
watch([teamID, daemonID, provider, accessRevoked], () => { void loadList() })
watch(accessRevoked, revoked => {
  if (!revoked) return
  directoryError.value = ''
  listGeneration++
  historyGeneration++
  teams.value = []
  members.value = []
  offers.value = []
  deliveryTaskID.value = ''
  messageActions.value = groupSource.value = taskSource.value = null
  historyContext.value = null
  moreOpen.value = showTask.value = showParticipants.value = showRun.value = false
  assignTaskOpen.value = showContext.value = sessionFullscreen.value = false
}, { flush: 'sync' })
watch([teamID, sessionID], () => { sessionFullscreen.value=false; readingAnchor=undefined;readingDuringBackfill=false; groupSource.value=null;messageActions.value=null;historyGeneration++;newMessageCount.value=0;atBottom.value=true;assignTaskOpen.value=false; taskSource.value=null; historyContext.value=null; restoredSessionID = ''; browseScope.value={type:'team',teamId:teamID.value} })
watch([loading, () => events.value.length], restoreReadingPosition)
onMounted(() => {
  window.addEventListener('online', retryDirectory)
  daemonID.value = typeof route.query.daemon === 'string' ? route.query.daemon : ''
  provider.value = isTeamProvider(route.query.provider) ? route.query.provider : ''
  void loadList()
})
onBeforeUnmount(()=>{window.removeEventListener('online', retryDirectory);historyGeneration++;saveReadingPosition()})
</script>

<style scoped>
.approval-history-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.approval-history-footer::before, .approval-history-footer::after {
  content: '';
  flex: 0 1 32px;
  border-top: 1px solid var(--border);
}
.approval-history-footer button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--fg-secondary);
  font: 500 13px/1.4 var(--font-body);
  cursor: pointer;
}
@media (hover: hover) {
  .approval-history-footer button:hover:enabled { background: var(--surface-hover); color: var(--fg); }
}
.approval-history-footer button:focus-visible { outline: 2px solid var(--accent); }
.approval-history-footer button:disabled { cursor: progress; }
.approval-history-footer svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.6; }

.call-status { display: flex; flex-wrap: wrap; gap: 6px 12px; color: var(--fg-secondary); font-size: 11px; }
.call-status.uncertain,.call-status.blocked { color: var(--warning); }
.call-status.failed { color: var(--error); }
.call-status a { color: var(--accent); }

.access-lost { margin: auto; padding: 24px; text-align: center; color: var(--fg-secondary); }
.access-lost a { display: block; margin-top: 12px; color: var(--accent); }
.team-session-layout { height: 100dvh; min-height: 0; display: flex; position: relative; color: var(--fg); background: var(--bg); overflow: hidden; }.session-panel { width: var(--session-list-width); flex: 0 0 var(--session-list-width); display: flex; flex-direction: column; border-right: 1px solid var(--sidebar-border, var(--border)); background: var(--surface); }.session-panel-header { min-height: 66px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px 10px 16px; border-bottom: 1px solid var(--border); box-sizing: border-box; }.session-panel-header > div { min-width: 0; display: grid; gap: 4px; }.session-panel-header strong { overflow: hidden; font-size: 13px; text-overflow: ellipsis; }.session-panel-header small { color: var(--fg-tertiary); font-size: 9px; }.session-panel-header a { color: var(--accent); font-size: 20px; text-decoration: none; }.filters { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; padding: 5px 9px 8px; }.filters select { min-width: 0; padding: 7px; border: 1px solid var(--border); border-radius: 7px; color: var(--fg-secondary); background: var(--bg); font-size: 9px; }.session-list { min-height: 0; flex: 1; overflow-y: auto; padding: 4px 8px 14px; }.session-list a { min-height: 54px; display: flex; align-items: center; gap: 9px; padding: 0 9px; border-radius: 8px; color: inherit; text-decoration: none; }.session-list a:hover,.session-list a.active { background: var(--surface-hover); }.session-list a.active { box-shadow: inset 2px 0 var(--accent); }.session-list a > div { min-width: 0; display: grid; gap: 4px; }.session-list strong { overflow: hidden; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }.session-list small { color: var(--fg-tertiary); font-size: 9px; }.state-dot { width: 7px; height: 7px; flex: 0 0 auto; border-radius: 50%; background: var(--fg-tertiary); }.state-dot.active { background: var(--success); }.state-dot.paused { background: var(--warning); }.conversation { min-width: 0; min-height: 0; flex: 1; display: flex; flex-direction: column; position: relative; }.conversation-header { min-height: 62px; display: flex; align-items: center; gap: 12px; padding: 0 18px; border-bottom: 1px solid var(--border); background: color-mix(in srgb, var(--bg) 92%, transparent); box-sizing: border-box; }.title-copy { min-width: 0; display: grid; gap: 2px; flex: 1; }.title-copy span { color: var(--fg-tertiary); font-size: 9px; }.title-copy strong { overflow: hidden; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }.header-actions { display: flex; align-items: center; gap: 6px; }.header-actions button,.session-state { padding: 6px 8px; border: 1px solid var(--border); border-radius: 7px; color: var(--fg-secondary); background: transparent; font-size: 9px; }.header-actions button { cursor: pointer; }.header-actions button.active { color: var(--accent); background: var(--accent-muted); }.session-state.active { color: var(--success); }.session-state.paused { color: var(--warning); }.mobile-back { display: none; color: var(--fg); font-size: 25px; text-decoration: none; }.return-notice,.error-banner { padding: 7px 16px; border-bottom: 1px solid var(--border); color: var(--fg-secondary); background: var(--surface); font-size: 10px; }.error-banner { color: var(--error); }.messages { min-height: 0; flex: 1; display: flex; flex-direction: column; gap: 16px; overflow-y: auto; overflow-x: hidden; padding: 24px var(--session-content-gutter) 190px; scrollbar-gutter: stable; }.event { display: flex; flex-direction: column; gap: 6px; }.event-meta { display: flex; justify-content: space-between; color: var(--fg-tertiary); font: 9px var(--font-mono); }.reference { text-align: left; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; align-self: flex-start; padding: 3px 7px; border: 0; border-radius: 6px; color: var(--accent); background: var(--accent-muted); font-size: 9px; cursor: pointer; }.event-actions { min-height: 18px; display: flex; justify-content: flex-end; gap: 9px; color: var(--fg-tertiary); font-size: 9px; opacity: .72; }.event-actions button { border: 0; color: var(--fg-tertiary); background: none; font-size: 9px; cursor: pointer; }.event-actions button:hover { color: var(--accent); }.system-event { display: grid; gap: 5px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface); }.system-event strong { color: var(--fg-secondary); font-size: 10px; }.system-event span { white-space: pre-wrap; color: var(--fg-tertiary); font-size: 10px; line-height: 1.6; }.empty { min-height: 260px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--fg-tertiary); font-size: 11px; text-align: center; }.empty strong { color: var(--fg-secondary); font-size: 14px; }.composer-shell { position: absolute; right: var(--session-content-gutter); bottom: 20px; left: var(--session-content-gutter); z-index: 30; padding: 10px; border: 1px solid var(--border); border-radius: 14px; background: color-mix(in srgb, var(--surface) 94%, transparent); box-shadow: 0 10px 32px rgba(0,0,0,.16); backdrop-filter: blur(16px); }.reply-preview { display: flex; justify-content: space-between; gap: 10px; margin: -2px 0 8px; padding: 6px 8px; border-radius: 7px; color: var(--fg-secondary); background: var(--accent-muted); font-size: 9px; }.reply-preview span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }.reply-preview button { border: 0; color: var(--fg-secondary); background: none; cursor: pointer; }.composer-row { display: flex; align-items: flex-end; gap: 8px; margin-top: 8px; }.composer-row textarea { min-height: 38px; max-height: 150px; flex: 1; resize: vertical; padding: 9px 10px; border: 0; outline: 0; color: var(--fg); background: transparent; font: 13px/1.5 var(--font-body); }.send-button { width: 34px; height: 34px; border: 0; border-radius: 9px; color: #fff; background: var(--accent); font-size: 17px; cursor: pointer; }.send-button:disabled { opacity: .4; cursor: not-allowed; }.composer-status { margin: 5px 3px 0; color: var(--fg-tertiary); font-size: 9px; }
@media(max-width:768px){.session-panel{display:none}.mobile-back{display:block}.conversation-header{padding:0 12px}.header-actions .session-state{display:none}.header-actions button{padding:6px}.messages{padding-block:18px 180px}.composer-shell{right:10px;bottom:10px;left:10px}}

/* Shared conversation layout from team-collaboration.html. */
.conversation-header { height:62px; min-height:62px; flex:0 0 auto; padding:0 18px; background:var(--bg); }
.title-copy { gap:2px; }.title-copy strong { font-size:14px; font-weight:650; line-height:19px; letter-spacing:-.01em; }.title-copy span { font:10.5px/14px var(--font-mono); color:var(--fg-tertiary); }
.session-state { border-radius:999px; padding:4px 10px; font-size:12px; }.session-id-box { display:flex; align-items:center; gap:6px; min-height:32px; padding:3px 5px 3px 9px; border:1px solid var(--border); border-radius:var(--radius-md); color:var(--fg-secondary); font:12px var(--font-mono); }.session-id-box button { border:0; padding:0; width:22px; height:22px; }.session-id-box svg { width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:1.7; }.header-actions .session-more-trigger { display:grid; place-items:center; width:32px; height:32px; padding:0; border-radius:var(--radius-md); }
.session-more-trigger svg { width:17px; height:17px; fill:currentColor; }
.session-more-trigger:hover,.session-more-trigger[aria-expanded=true] { background:var(--surface-hover); }
.task-strip { min-height:34px; display:flex; align-items:center; gap:8px; padding:5px 20px; border-bottom:1px solid var(--border); color:var(--fg-secondary); font-size:11px; }.task-strip button { color:var(--accent); border:0; background:none; cursor:pointer; font:inherit; }.task-strip > span { padding:3px 7px; background:var(--surface-active); border-radius:5px; font-size:10px; }
.people-strip { display:flex; flex:0 0 auto; align-items:center; gap:8px; padding:10px 20px; border-bottom:1px solid var(--border); overflow-x:auto; white-space:nowrap; font-size:11px; }.people-strip button { flex:none; border:0; background:none; padding:5px 0; color:var(--accent); font:inherit; cursor:pointer; }.people-strip .agent-chip { display:flex; align-items:center; gap:5px; padding:6px 8px; border:1px solid var(--border); border-radius:5px; color:var(--fg-secondary); background:var(--surface); font-size:10px; }.agent-chip i { width:5px; height:5px; border-radius:50%; background:var(--fg-tertiary); }.agent-chip i.online { background:var(--success); }.participant-avatars { display:flex; gap:3px; }.participant-avatars span { display:grid; place-items:center; width:21px; height:21px; border:1px solid var(--border-light); border-radius:50%; color:var(--accent); background:var(--accent-muted); font-size:10px; }.strip-divider { height:18px; width:1px; flex:none; background:var(--border); margin:0 3px; }.people-strip button.active { color:var(--fg); }.people-strip > button:nth-last-child(3),.people-strip > button:nth-last-child(2) { border:1px solid var(--border); border-radius:6px; padding:8px 12px; color:var(--fg-secondary); }
.session-filter-notice { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:7px 18px; background:var(--accent-subtle); border-bottom:1px solid var(--border); color:var(--fg-secondary); font-size:11px; }.session-filter-notice button { border:0; background:none; color:var(--accent); cursor:pointer; font:inherit; }
.messages { gap:14px; padding:24px var(--session-content-gutter) calc(var(--composer-reserve,190px) + 45px); }.event { display:flex; flex-direction:row; gap:11px; margin:0; max-width:none; }.event-body { flex:1; min-width:0; }.message-avatar { flex:0 0 27px; width:27px; height:27px; display:grid; place-items:center; border-radius:50%; color:var(--accent); background:var(--accent-muted); border:1px solid var(--border-light); font-size:11px; }.message-avatar.agent { border-radius:7px; color:var(--fg); background:var(--surface-active); font:11px var(--font-mono); }.event-meta { font-size:11px; color:var(--fg-secondary); margin:0 0 7px; justify-content:flex-start; gap:9px; }.event-meta span { color:var(--fg); font-weight:550; }.event-meta time { font-size:10px; color:var(--fg-tertiary); }
.event :deep(.msg-user) { max-width:100%; width:100%; box-sizing:border-box; color:var(--fg); background:var(--surface); border:1px solid var(--border); border-radius:0 8px 8px 8px; font-size:13px; line-height:1.85; padding:12px 15px; }.event :deep(.msg-agent) { width:100%; max-width:none; padding:0; }.event :deep(.block-role) { display:none; }.event :deep(.agent-body) { font-size:13px; line-height:1.8; }.event-actions { margin-top:8px; gap:8px; font-size:10px; }.event-actions button { margin-left:auto; color:var(--fg-secondary); }.event:not(.member_message):not(.agent_message) { color:var(--fg-secondary); font-size:11px; padding-left:39px; }.event:not(.member_message):not(.agent_message) .event-meta { display:none; }
.composer-shell { left:var(--session-content-gutter); right:var(--session-content-gutter); bottom:18px; padding:0; border:0; background:none; box-shadow:none; border-radius:0; }.composer-container { padding:0; background:var(--surface); border:1px solid var(--border-light); border-radius:var(--radius-xl); box-shadow:var(--shadow-md); }.textarea-resize-handle { height:6px; margin:4px 8px 0; cursor:ns-resize; display:flex; align-items:center; justify-content:center; }.textarea-resize-handle::after { content:''; width:32px; height:3px; border-radius:2px; background:var(--border-light); }.composer-row { display:block; padding:0; margin:0; }.composer-row textarea { width:100%; min-height:64px; max-height:400px; box-sizing:border-box; padding:13px 16px 5px; margin:0; border:0; background:none; resize:none; color:var(--fg); font:14px/1.55 var(--font-body); outline:none; }.composer-controls { display:flex; align-items:center; gap:8px; padding:8px 12px 11px; }.composer-context { margin-left:auto; color:var(--fg-tertiary); font:11px var(--font-mono); white-space:nowrap; }.send-button { width:32px; height:32px; flex:0 0 32px; border-radius:50%; font-size:18px; padding:0; }.composer-status { font-size:10px; margin:8px 0 0; color:var(--fg-tertiary); line-height:1.6; }
@media(max-width:768px){.conversation-header{padding:0 12px}.session-id-box{display:none}.messages{padding-block:20px calc(var(--composer-reserve,190px) + 30px)}.event{gap:8px}.people-strip{padding:10px 13px}.task-strip{padding:8px 13px}.composer-shell{left:12px;right:12px;bottom:12px}.composer-context{display:none}.composer-controls{gap:5px}.send-button{width:32px;height:32px}.conversation-header .session-state{display:inline-flex}}
.side-panel-backdrop { position:fixed; inset:0; z-index:109; background:var(--overlay); backdrop-filter:blur(2px); }
.event-meta { font-family:var(--font-body); }.event-meta small { color:var(--fg-secondary); font-size:11px; }.event-actions .context-receipt { margin-left:0; color:var(--accent); }.event-actions button:last-child { margin-left:auto; }.system-event { display:block; border:0; background:none; padding:0; text-align:center; font-size:11px; line-height:1.8; }.system-event strong { display:none; }.system-event span { font-size:11px; }.people-strip { padding:7px 18px; min-height:44px; box-sizing:border-box; }.people-strip .agent-chip { border-color:transparent; background:var(--surface-active); padding:4px 7px; }.people-strip>button:nth-last-child(3),.people-strip>button:nth-last-child(2) { padding:4px 8px; border-color:transparent; background:none; font-size:11px; }.materials-button { border:1px solid var(--border); border-radius:6px; padding:5px 8px; color:var(--fg-secondary); background:none; font:11px var(--font-body); cursor:pointer; }.composer-shell { bottom:20px; }.composer-status { display:flex; justify-content:space-between; }
@media(max-width:768px){.event :deep(.msg-user),.event :deep(.agent-body){font-size:12px}.composer-row textarea{font-size:16px}.people-strip{padding:6px 12px}.messages{padding-block:14px calc(var(--composer-reserve,190px) + 30px);gap:12px}.composer-status{display:none}.composer-shell{bottom:12px}}
.people-strip { flex-wrap:wrap; overflow:visible; white-space:normal; }
.people-strip button { white-space:nowrap; }
@media(max-width:768px) { .people-strip { gap:6px; }.people-strip .strip-divider { display:none; }.materials-button { margin-left:auto; } }
.new-team-messages{position:absolute;bottom:calc(var(--composer-reserve, 190px) + 30px);left:50%;z-index:30;padding:8px 16px;border:1px solid var(--border);border-radius:20px;background:var(--surface);color:var(--accent)}
/* Match the confirmed shared chat: white timeline, own messages on the right. */

.conversation,.conversation-header,.messages { background:var(--surface); }
.event.member_message { padding:16px 0; border-bottom:1px solid var(--border); }
.event.member_message .event-body { flex:0 1 auto; width:fit-content; max-width:85%; }
.event.member_message :deep(.msg-user) { width:auto; border:0; background:transparent; padding:4px 0; }
.event.own-message { flex-direction:row-reverse; }
.event.own-message .event-meta { justify-content:flex-end; }
.event.own-message :deep(.msg-user) { padding:12px 16px; background:var(--accent-muted); border-radius:12px 12px 3px 12px; }
.event.own-message .event-body>small { display:block; text-align:right; font-size:10px; color:var(--fg-secondary); margin-top:7px; }
.composer-tool,.materials-button { min-height:32px; padding:5px 8px; border:0; border-radius:6px; color:var(--fg-secondary); background:none; font:11px var(--font-body); cursor:pointer; }
.composer-tool:hover:not(:disabled),.materials-button:hover { background:var(--surface-hover); }
.composer-tool:disabled { opacity:.45; cursor:not-allowed; }
@media(max-width:768px) { .team-session-layout { height:100dvh; }.event.member_message .event-body { max-width:88%; }.composer-tool,.materials-button { min-height:44px; } }
@media(max-width:768px) {
  .composer-controls { display:grid; grid-template-columns:auto 1fr auto; }
  .composer-status.composer-problem { display:block; }
}
.event-actions .post-assignment{color:var(--accent);margin-left:0}.event-actions button:last-child{margin-left:0;min-width:32px}
.event-meta { flex-wrap:wrap; }
.system-event time,.call-status time,.event-body > time { color:var(--fg-secondary); font:11px var(--font-body); }
.composer-shell { inset-inline:0; bottom:0; padding:0; background:none; backdrop-filter:none; pointer-events:none; }
.composer-container { margin-inline:var(--session-content-gutter); pointer-events:auto; }
.composer-footnote {
  display:flow-root; padding:0 var(--session-content-gutter) max(18px,env(safe-area-inset-bottom));
  background:color-mix(in srgb,var(--bg) 72%,transparent);
  -webkit-backdrop-filter:blur(16px); backdrop-filter:blur(16px);
}
@media(max-width:768px) {
  .composer-footnote { padding-bottom:max(12px,env(safe-area-inset-bottom)); }
}
.active-activity::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-inline-end: 6px; border-radius: 50%; background: var(--accent); }
@media (prefers-reduced-motion: no-preference) {
  .active-activity::before { animation: team-activity-pulse 1.3s ease-in-out infinite alternate; }
  @keyframes team-activity-pulse { to { opacity: .35; } }
}
.role-action{cursor:pointer;border-radius:9px;border:1px solid var(--border);background:transparent;padding:9px 15px;color:inherit;font:inherit;font-size:14px}
.role-action.primary{background:var(--accent);color:#fff;border-color:transparent;font-weight:600}
.role-action:disabled{cursor:default;opacity:.48}
.peer-strip{display:flex;align-items:center;gap:10px;padding:8px 14px;border-bottom:1px solid var(--border);font-size:13px}.peer-strip strong{margin-right:auto}.peer-strip button{font:inherit;color:var(--accent);border:0;background:transparent;cursor:pointer}
.peer-editor{display:grid;gap:14px;font-size:14px}.peer-editor textarea,.peer-editor button{color:inherit;text-align:left;border:1px solid var(--border);border-radius:10px;background:none;padding:12px;width:100%;font:inherit;box-sizing:border-box;overflow-wrap:anywhere}.peer-editor textarea{display:block;margin-top:8px}.peer-editor button{cursor:pointer}.peer-editor button[aria-pressed=true]{background:color-mix(in srgb,var(--accent) 8%,transparent);border-color:var(--accent)}.peer-editor small{color:var(--fg-secondary)}.peer-editor button span:last-child{float:right;color:var(--accent)}
</style>
