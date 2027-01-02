<template>
  <div v-if="!cachePrivacyBlocked" class="session-layout session-reading-layout" :class="{ 'session-fullscreen': sessionFullscreen }">
    <ShareLinkDialog v-if="showShareManager" :key="sessionId" :session-id="sessionId" :title="sessionTitle" @close="showShareManager=false" @manage="showShareManager=false;router.push({path:'/settings',query:{section:'shares'}})" />
    <!-- Session List Panel -->
    <div class="session-panel">
      <TeamSessionBrowser v-if="browseScope.type === 'team' && teamAccess.enabled.value" :team-id="browseScope.teamId" @update:scope="browseScope = $event" />
      <template v-else>
      <div class="session-panel-header">
        <div class="session-panel-heading-copy">
          <h3>{{ uniqueHosts.length === 1 && !hasNoSessions ? daemonName : t('nav.sessions') }}</h3>
          <span v-if="waitingForSessions" role="status">{{ t('session.loading_list') }}</span>
          <span v-else>{{ t('session.count_summary', { total: hostScopedSessions.length, running: runningSessionCount }) }}</span>
        </div>
        <button class="btn-icon session-new-button" :title="t('session.new_session')" @click="emitNewSession">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
        </button>
      </div>
      <SessionScopeSwitcher v-if="teamAccess.enabled.value" :model-value="browseScope" :teams="browseTeams" class="personal-scope-switcher" @update:model-value="browseScope = $event" />
      <div v-if="uniqueHosts.length || selectedHostId" ref="hostFilterEl" class="host-filter-popover">
        <button ref="hostFilterTrigger" type="button" class="agent-filter-trigger host-filter-trigger"
          :aria-expanded="hostFilterOpen" aria-controls="session-host-filter" @click.stop="toggleHostFilter">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21h8M12 16v5"/></svg>
          <span class="host-filter-copy"><small>{{ t('session.host_filter_label') }}</small><span>{{ selectedHostLabel }}</span></span>
          <svg class="agent-filter-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        <div v-if="hostFilterOpen" id="session-host-filter" class="agent-filter-menu host-filter-menu">
          <input ref="hostFilterSearch" v-model="hostSearch" class="host-filter-search" type="search"
            :placeholder="t('session.host_filter_search')" :aria-label="t('session.host_filter_search')" />
          <div class="host-filter-options">
            <button v-for="host in filteredHostOptions" :key="host.daemon_id" type="button"
              class="agent-filter-option host-filter-option" :data-host-filter="host.daemon_id"
              :aria-pressed="selectedHostId === host.daemon_id" @click="selectHostFilter(host.daemon_id)">
              <span :class="['status-dot', { online: host.online }]" aria-hidden="true"></span>
              <span class="host-filter-copy"><span>{{ host.name }}</span><small>{{ host.daemon_id ? `${navigationFresh ? (host.online ? t('dashboard.online') : t('dashboard.offline')) : t('session.cache_status_unknown')} · ${host.daemon_id}` : t('session.host_filter_all_hint') }}</small></span>
              <span v-if="!waitingForSessions" class="agent-filter-count">{{ host.count }}</span>
              <span class="host-filter-check" aria-hidden="true">{{ selectedHostId === host.daemon_id ? '✓' : '' }}</span>
            </button>
            <p v-if="!filteredHostOptions.length" class="host-filter-empty">{{ t('session.host_filter_no_match') }}</p>
          </div>
        </div>
      </div>
      <div v-if="!hasNoSessions" ref="agentFilterEl" class="agent-filter-popover">
        <button
          type="button"
          class="agent-filter-trigger"
          aria-haspopup="menu"
          :aria-expanded="agentFilterOpen"
          @click.stop="hostFilterOpen = false; agentFilterOpen = !agentFilterOpen"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg>
          <span class="agent-filter-trigger-label">{{ activeAgentFilter.label }}（{{ activeAgentFilter.count }}）</span>
          <svg class="agent-filter-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        <div v-if="agentFilterOpen" class="agent-filter-menu" role="menu" :aria-label="t('session.agent_filter_label')">
          <button
            v-for="option in agentFilterOptions"
            :key="option.value"
            type="button"
            class="agent-filter-option"
            role="menuitemradio"
            :aria-checked="selectedAgentType === option.value"
            :data-agent-filter="option.value"
            @click="selectAgentFilter(option.value)"
          >
            <svg class="agent-filter-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10"/></svg>
            <span class="agent-filter-option-label">{{ option.label }}</span>
            <span class="agent-filter-count">{{ option.count }}</span>
          </button>
        </div>
      </div>
      <div class="session-panel-presence">
        <template v-if="!hasNoSessions || showingCachedNavigation">
          <span :class="['status-dot', { online: !showingCachedNavigation && scopedOnlineHostCount > 0 }]" aria-hidden="true"></span>
          <span class="session-panel-presence-copy" role="status" :title="sidebarPresenceDetail">{{ sidebarPresenceLabel }}</span>
        </template>
        <SessionSyncControl v-if="!archivedView" @new="emitNewSession" />
        <button v-if="!hasNoSessions" type="button" class="session-search-toggle" :aria-label="t('workspace.search_sessions')" :aria-expanded="sessionSearchOpen" @click="toggleSessionSearch"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16 16 4 4"/></svg></button>
      </div>
      <div v-if="sessionSearchOpen" class="session-browser-search"><input v-model="sessionSearch" type="search" :aria-label="t('workspace.search_session_titles')" :placeholder="t('continuity.search')" /></div>
      <div v-if="sessionSearchOpen && !archivedView" class="find-tabs">
        <button v-for="key in ['', 'recent', 'watched']" :key="key" :aria-pressed="findScope===key" @click="findScope=key">{{t('continuity.'+(key||'all'))}}</button>
        <button @click="router.push('/inbox')">{{ t('continuity.pending') }}</button>
        <button v-if="currentSession && !currentSession.team_binding && connected" :aria-label="t(watching?'continuity.unwatch':'continuity.watch')" @click="setWatching">{{ watching?'★':'☆' }}</button>
      </div>
      <div v-if="!connected || findError" class="find-tabs" role="status">{{ t(!connected?'continuity.cached':findError) }}
        <button :disabled="connecting" @click="connected?findSessions():connect()">{{t(connected?'continuity.retry':'continuity.refresh')}}</button>
      </div>
      <div ref="sidebarScroller" class="session-list" v-on="interaction">
        <button v-if="archivedView" type="button" class="archive-back" @click="leaveArchived">‹ <span> {{ t('mobile.back_to_sessions') }} </span></button>
        <template v-for="s in sidebarEntries" :key="sidebarEntryKey(s)">
          <div v-if="s.kind === 'inProgress'" class="project-section-label progress-section-label" :data-list-entry="sidebarEntryKey(s)">
            {{ t('session.in_progress_group') }} · {{ s.count }}
          </div>
          <div v-else-if="s.kind === 'projectsLabel'" class="project-section-label" :data-list-entry="sidebarEntryKey(s)">
            <span>{{ t('workspace.projects') }}</span>
            <CreateProjectControl @created="refreshProjects" />
          </div>
          <div v-else-if="s.kind === 'project'" class="project-heading" :data-list-entry="sidebarEntryKey(s)" :draggable="!s.__cached" @dragstart="dragProjectId = s.id" @dragover.prevent @drop.prevent="dropOnProject(s.id)">
            <button type="button" class="project-toggle" :aria-expanded="!collapsedProjects[s.id]" @click="toggleProject(s.id)">
              <svg v-if="collapsedProjects[s.id]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M3 10V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2M4 10h17l-3 10H2z"/></svg>
              <span>{{ s.name }}</span><small v-if="!waitingForSessions">{{ s.count }}</small>
            </button>
            <button type="button" v-if="!s.__cached" class="project-menu-button" :title="t('workspace.project_actions')" @click="projectMenuId = projectMenuId === s.id ? null : s.id">···</button>
            <div v-if="projectMenuId === s.id" class="project-menu">
              <button @click="newSessionProjectId = s.id; emitNewSession(); projectMenuId = null"> {{ t('workspace.create_in_project') }} </button>
              <button @click="editProjectName(s.id)"> {{ t('workspace.rename') }} </button>
              <button @click="shiftProject(s.id, -1)"> {{ t('workspace.move_up') }} </button>
              <button @click="shiftProject(s.id, 1)"> {{ t('workspace.move_down') }} </button>
              <button v-if="s.can_delete" class="danger" @click="confirmProjectDeletion(s.id)">{{ t('workspace.delete_project') }}</button>
            </div>
          </div>
          <div v-else-if="s.kind === 'ungrouped'" class="project-heading ungrouped-heading" :data-list-entry="sidebarEntryKey(s)" @dragover.prevent @drop.prevent="dropOnProject(null)"> {{ t('workspace.ungrouped') }} <small v-if="!waitingForSessions">{{ s.count }}</small></div>
          <button v-else-if="s.kind === 'loadMore'" type="button" :class="['archive-back', { 'project-load-more': s.id !== 'ungrouped' }]" :data-list-entry="sidebarEntryKey(s)" :data-project-load-more="s.id" @click="loadMoreSidebar(s.id)"> {{ t('attention.load_more') }} </button>
          <div v-else :class="['session-list-item', { active: s.session_id === sessionId, 'pending-delete': s.__pendingDelete, 'has-children': s.children?.length, 'in-project': s.project_id && !s.__inProgress }]"
            :data-session-row="s.session_id" :data-list-entry="sidebarEntryKey(s)" role="link" tabindex="0"
            :draggable="!s.__cached && !s.__inProgress" @dragstart="dragSessionId = s.__inProgress ? null : s.session_id" @dragend="dragSessionId = null" @dragover.prevent @drop.prevent="dropOnSession(s)"
            @click="openSidebarSession(s)" @keydown.enter.self.stop.prevent="openSidebarSession(s)">
            <span v-if="s.children && s.children.length" class="sl-fold" role="button" tabindex="0" :aria-expanded="!!folded[s.session_id]" @click.stop="toggleFold(s.session_id)" @keydown.enter.stop.prevent="toggleFold(s.session_id)" @keydown.space.stop.prevent="toggleFold(s.session_id)">{{ folded[s.session_id] ? '▾' : '▸' }}</span>
            <span :class="['status-dot', sidebarRowStatus(s)]" style="width:7px;height:7px;"></span>
            <div class="sl-info">
              <div :class="['sl-title', { mono: !s.title || s.title.startsWith('Terminal Session') }]">
                <SessionPinBadge v-if="!archivedView && s.pinned" />
                <input v-if="renamingId === s.session_id" class="ss-rename-input" v-model="renameInput" maxlength="60"
                  @click.stop @keydown.enter.stop="finishSidebarRename(s)" @keydown.escape.stop="cancelRename" @blur="finishSidebarRename(s)" />
                <template v-else>{{ s.title || s.session_id.slice(0, 8) }}</template><span v-if="s.new_badge_pending" class="session-new-badge">NEW</span>
              </div>
              <div class="sl-meta"><AgentBadge :agent="s.agent_type" size="sm" /><span v-if="s.sync_stopped_at">{{ t('sync.stopped') }}</span><span v-else-if="s.__inProgress" class="sl-status">{{ sessionStatusLabel(sidebarRowStatus(s)) }}</span>{{ formatRelativeTime(s.last_activity_at || s.created_at) }}<span v-if="!selectedHostId && uniqueHosts.length > 1" :title="sessionHostName(s)"> · {{ sessionHostName(s) }} {{ searching ? '· '+s.daemon_id?.slice(-6) : '' }}</span><span v-if="searching">{{s.project_name || s.cwd}}</span><span v-if="s.subagent_count > 0"> · {{ t('session.sub_agents', { n: s.subagent_count }) }}</span></div>
            </div>
            <SessionActions v-if="!s.__cached" :session="s" :projects="projects" :archived-view="archivedView"
              :can-act="canUseSidebarActions" @menu-state="holdMenu"
              @startRename="startRename" @deleted="onDeleted" @pinned="onPinned" @moved="onMoved" @archived="onArchived" />
          </div>
          <div v-if="s.kind === 'session' && s.children && s.children.length && folded[s.session_id]" class="sl-children" :data-session-row="s.session_id">
            <div v-for="c in s.children" :key="c.agentId" class="sl-child" role="button" tabindex="0"
              :class="{ active: s.session_id === sessionId && c.agentId === focusedSubAgentId }"
              :title="c.title || c.agentId.slice(0, 8)"
              @click.stop="openSidebarSession(s, c.agentId)"
              @keydown.enter.stop.prevent="openSidebarSession(s, c.agentId)">
              <span class="sl-child-indent">↳</span>
              <span class="sl-child-title">{{ c.title || c.agentId.slice(0, 8) }}</span>
            </div>
          </div>
        </template>
        <button v-if="!archivedView" class="archived-entry" type="button" @click="openArchived()"> {{ t('team.task_filter.archived') }} <span v-if="!waitingForSessions">{{ archivedCount }}</span></button>
        <div v-if="!waitingForSessions && !hasNoSessions && !visibleSessions.length && !finding && !findError && connected && !findRows.length" class="host-filter-empty" role="status">
          <p>{{ t('session.host_filter_empty') }}</p>
          <button type="button" @click="selectedHostId = ''; selectedAgentType = 'all'; sessionSearch = ''">{{ t('session.host_filter_reset') }}</button>
        </div>
      </div>
      </template>
    </div>

    <!-- Chat Main Area -->
    <div class="chat-area session-reading-pane">
      <a v-if="teamReturnRoute" class="team-return-banner" :href="router.resolve(teamReturnRoute).href" @click.prevent="returnToTeamSession">{{ t('workspace.return_shared_session') }}</a>
      <div v-if="waitingForSessions && hasNoSessions && !accessDenied && !historyReadFailed"
        class="session-history-loading" role="status" data-testid="session-list-loading">
        <span class="session-history-spinner" aria-hidden="true"></span>
        <div class="session-history-loading-title">{{ t('session.loading_list') }}</div>
        <template v-if="sessionListSlow">
          <div class="session-history-loading-slow">{{ t('session.loading_slow') }}</div>
          <button type="button" class="session-history-retry" data-testid="session-list-retry"
            @click="retrySessionList">{{ t('common.retry') }}</button>
        </template>
      </div>
      <!-- The session list can arrive after the replay request on a direct URL. -->
      <div
        v-else-if="hasNoSessions && isLoading"
        class="session-history-loading"
        data-testid="session-history-loading"
        role="status"
        aria-live="polite"
      >
        <span class="session-history-spinner" aria-hidden="true"></span>
        <div class="session-history-loading-title">{{ t('session.loading_history') }}</div>
        <template v-if="isSlowLoading">
          <div class="session-history-loading-slow">{{ t('session.loading_slow') }}</div>
          <button
            type="button"
            class="session-history-retry"
            data-testid="session-history-retry"
            @click="retryHistory"
          >{{ t('common.retry') }}</button>
        </template>
      </div>

      <!-- Full-area empty state when no sessions exist at all -->
      <div v-else-if="accessDenied" class="session-history-loading" role="alert">{{ t('session.access_unavailable') }}</div>
      <div v-else-if="hasNoSessions && historyReadFailed" class="session-history-loading" role="alert" data-testid="session-history-error">
        <p>{{ historyFeedback }}</p>
        <button type="button" class="session-history-retry" @click="retryHistory">{{ t('common.retry') }}</button>
      </div>
      <div v-else-if="hasNoSessions" class="chat-welcome">
        <svg class="welcome-icon" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2z"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/>
        </svg>
        <h2 class="welcome-title">{{ isDaemonOnline ? t('session.empty_no_session_title') : t('session.empty_no_host_title') }}</h2>
        <p class="welcome-desc">{{ isDaemonOnline ? t('session.empty_no_session_desc') : t('session.empty_no_host_desc') }}</p>
        <button v-if="isDaemonOnline" class="btn btn-accent welcome-btn" @click="emitNewSession">{{ t('session.new_session') }}</button>
      </div>

      <!-- Normal chat UI (only when sessions exist) -->
      <template v-else>
      <!-- Chat Toolbar -->
      <div class="chat-toolbar" :style="{ position: 'relative', zIndex: toolbarOverflowOpen ? 50 : undefined }">
        <div class="session-toolbar-identity">
          <button
            type="button"
            class="session-toolbar-back"
            :title="focusedSubAgentId ? t('session.back_to_parent') : t('mobile.back_to_sessions')"
            :aria-label="focusedSubAgentId ? t('session.back_to_parent') : t('mobile.back_to_sessions')"
            @click="focusedSubAgentId ? router.push(`/session/${sessionId}`) : $router.push('/')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
          <div class="session-toolbar-titles">
            <span v-if="focusedSubAgentId" class="session-toolbar-title" :title="`${sessionTitle || sessionId?.slice(0, 8)} › ${focusedSubAgentInfo?.title || focusedSubAgentId.slice(0, 8)}`">{{ sessionTitle || sessionId?.slice(0, 8) }} › {{ focusedSubAgentInfo?.title || focusedSubAgentId.slice(0, 8) }}</span>
            <span v-else class="session-toolbar-title" :title="sessionTitle || sessionId?.slice(0, 8)">{{ sessionTitle || sessionId?.slice(0, 8) }}</span>
            <span class="session-toolbar-host" :title="toolbarContextParts.join(' · ')">
              <template v-for="(part, index) in toolbarContextParts" :key="`${part}-${index}`">
                <i v-if="index" aria-hidden="true"></i><span>{{ part }}</span>
              </template>
            </span>
          </div>
        </div>
        <div class="session-toolbar-actions">
          <span :class="['status-pill', statusClass, { 'loading-more': isLoadingBackward }]" role="status" aria-live="polite" :aria-busy="isLoadingBackward"><span class="pulse"></span><span class="status-pill-label">{{ toolbarStatusLabel }}</span></span>
        <div class="session-id-box">
          <code class="session-id-text">{{ sessionId?.slice(0, 8) }}</code>
          <button class="copy-btn" @click="copySessionId" :title="copied ? t('common.copied') : t('session.actions.copy_id')">
            <svg v-if="!copied" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>
            <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>
          </button>
        </div>
        </div>
      </div>

      <div v-if="currentSessionOutsideFilter || browseScope.type === 'team'" class="session-filter-notice" role="status">
        <span>{{ t('session.host_filter_retained') }}</span>
        <button type="button" @click="showCurrentSessionInList">{{ t('session.host_filter_show_current') }}</button>
      </div>

      <div ref="toolbarOverflowEl" :class="['toolbar-overflow', { 'mobile-session-toolbar-overflow': isMobile }]">
        <SessionFullscreenToggle v-model="sessionFullscreen" :escape-blocked="toolbarOverflowOpen || showShareManager || showHelpModal || (!!currentPlan && planPanelOpen) || fileChangePanelOpen" />
        <button type="button" class="toolbar-more-btn" :aria-label="t('session.actions.more')" :aria-expanded="toolbarOverflowOpen" @click.stop="toolbarOverflowOpen = !toolbarOverflowOpen">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>
        </button>
        <div v-if="toolbarOverflowOpen" class="toolbar-overflow-menu" role="menu">
          <button v-if="mobileHandoff.eligible(currentSession)" class="toolbar-overflow-item" type="button" role="menuitem"
            data-toolbar-action="handoff" @click="handoffFromDetail">{{ handoffTitle }}</button>
          <small v-else-if="mobileHandoff.notice(currentSession)" role="status" class="handoff-permission-note">{{ mobileHandoff.notice(currentSession) }}</small>
          <button v-if="!accessDenied && !focusedSubAgentId" class="toolbar-overflow-item verify-control" type="button" role="menuitem"
            :disabled="checkingControl || connecting" data-toolbar-action="recheck" @click="recheckControl">
            <strong>{{t('continuity.recovery')}}</strong>
            <span>{{t('continuity.'+recoveryState)}}</span>
            <span v-if="stopRecord?.pending">{{t('session.stop_unknown')}} · {{stopRecord.target.slice(-8)}}</span>
            <small v-if="bindingCheck?.id===sessionId">{{ t('session.last_checked',{time:bindingCheck.at.toLocaleTimeString(locale)}) }}</small>
            <span v-if="queueBlocked && queueItems.length">{{t(queueBlocked==='execution_unresolved'?'session.queue.unknown':'continuity.paused')}} · {{queueItems.length}}</span>
          </button>
          <button v-if="progressData" class="toolbar-overflow-item" role="menuitem" @click="toolbarOverflowOpen=false;jumpProgress()">{{ t('continuity.progress') }}</button>
          <button v-if="progressFailed && connected" class="toolbar-overflow-item" @click="progress.load()">{{t('continuity.failed')}} · {{t('continuity.retry')}}</button>
          <template v-if="returnView && !focusedSubAgentId && connected">
            <button v-if="continuity.saved.value" class="toolbar-overflow-item" type="button" role="menuitem" @click="toolbarOverflowOpen=false;continuity.jump(continuity.saved.value)">{{ t('continuity.left') }}</button>
            <button v-if="unreadTarget" class="toolbar-overflow-item" data-reading-action="first" type="button" role="menuitem" @click="toolbarOverflowOpen=false;continuity.jump(unreadTarget)">{{ t('continuity.resume') }}</button>
            <button v-if="returnView.read!==returnView.latest && returnView.latest!=='0'" class="toolbar-overflow-item" data-reading-action="mark" type="button" :disabled="!continuity.synced.value" role="menuitem" @click="toolbarOverflowOpen=false;continuity.mark()">{{ t('continuity.mark') }}</button>
            <button v-if="continuity.syncFailed.value" class="toolbar-overflow-item" type="button" @click="continuity.start()">{{ t('continuity.retry') }}</button>
          </template>
          <button v-if="!focusedSubAgentId" type="button" class="toolbar-overflow-item" data-toolbar-action="share" role="menuitem" @click="toolbarOverflowOpen=false; showShareManager=true">{{ t('sharing.share') }}</button>
          <button type="button" class="toolbar-overflow-item" data-toolbar-action="refresh-latest" role="menuitem"
            :disabled="!connected || latestRequest !== null || (latestCursor === undefined && isLoading)" @click="refreshLatestMessages">
            <span>{{ t('session.actions.refresh_latest') }}</span><span aria-hidden="true">↻</span>
          </button>
          <ComputerUseStatus v-if="computerUseSession" :key="sessionId" :host="daemonName" :messages="messages"
            :writable="computerUseWritable" :busy="computerUseBusy" :diagnostics="cuDiagnostics" @draft="prepareComputerUseDraft" />
          <button v-if="currentSessionAgent==='codex' && currentSession?.control_mode==='managed' && !focusedSubAgentId" type="button" class="toolbar-overflow-item" data-toolbar-action="codex-quota" role="menuitem" @click="openCodexQuota"><span>{{ codexQuota?.title || t('codex_quota.title') }}<small class="tool-visibility-hint">{{ codexQuota?.summary }}</small></span></button>
          <button v-if="currentSessionAgent==='zcode' && !focusedSubAgentId" type="button" class="toolbar-overflow-item" data-toolbar-action="zcode-quota" role="menuitem" @click="openZcodeQuota"><span>{{ zcodeQuota?.title || t('zcode_quota.title') }}<small class="tool-visibility-hint">{{ zcodeQuota?.summary }}</small></span></button>
          <button v-if="isMobile" type="button" class="toolbar-overflow-item toolbar-overflow-action" role="menuitemcheckbox"
            :aria-checked="mobileShowToolCalls" data-toolbar-action="show-tool-calls" @click="toggleMobileToolCalls">
            <span><span>{{ t('session.show_tool_calls') }}</span><small class="tool-visibility-hint">{{ t('session.tool_visibility_hint') }}</small></span>
            <span class="tool-visibility-switch" :class="{ enabled: mobileShowToolCalls }" aria-hidden="true"></span>
          </button>
          <div v-if="contextTokens || focusedSubAgentTokenTotal > 0 || parentTotalTokens !== null || currentModel || effortVisible" class="toolbar-overflow-metrics">
            <span v-if="!focusedSubAgentId && currentModel" class="toolbar-overflow-metric">{{ currentModel }}</span>
            <span v-if="!focusedSubAgentId && effortVisible" class="toolbar-overflow-metric">{{ effortLabel }}</span>
            <span v-if="contextTokens" class="toolbar-overflow-metric">{{ contextTokens }}</span>
            <span v-if="focusedSubAgentId && focusedSubAgentTokenTotal > 0" class="toolbar-overflow-metric">{{ fmtTk(focusedSubAgentTokenTotal) }}</span>
            <span v-if="!focusedSubAgentId && parentTotalTokens !== null" class="toolbar-overflow-metric">{{ fmtTk(parentTotalTokens) }}</span>
          </div>
          <button
            v-if="currentPlan && !focusedSubAgentId"
            type="button"
            data-toolbar-action="plan"
            :class="['toolbar-overflow-item', 'toolbar-overflow-action', 'plan-toolbar-button', { active: !isMobile && planPanelOpen, complete: planCompleted === currentPlan.items.length }]"
            role="menuitem"
            :aria-label="planButtonLabel"
            :aria-expanded="!isMobile && planPanelOpen"
            @click="togglePlanFromOverflow"
          >
            <span class="toolbar-overflow-item-label"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3.5 5 1.5 1.5L8 3.5M10 5h6M3.5 11 5 12.5 8 9.5M10 11h6M3.5 17 5 18.5l3-3M10 17h6" /></svg><span>{{ t('plan.title') }}</span></span>
            <code>{{ planCompleted }} / {{ currentPlan.items.length }}</code>
          </button>
          <button
            v-if="fileChangeMessages.length && !focusedSubAgentId"
            type="button"
            data-toolbar-action="edited-files"
            :class="['toolbar-overflow-item', 'toolbar-overflow-action', 'file-change-toolbar-button', { active: fileChangePanelOpen }]"
            role="menuitem"
            :aria-label="fileChangeButtonLabel"
            :aria-expanded="fileChangePanelOpen"
            @click="toggleFileChangeFromOverflow"
          >
            <span class="toolbar-overflow-item-label"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3.5h12v13H4zM7 7h6M7 10h6M7 13h4" /></svg><span>{{ t('session.file_change_title') }}</span></span>
            <code>{{ fileChangeFileCount }}</code>
          </button>
          <div v-if="(currentPlan || fileChangeMessages.length) && !focusedSubAgentId" class="toolbar-overflow-separator"></div>
          <button type="button" class="toolbar-overflow-item" data-toolbar-action="copy-id" role="menuitem" @click="copySessionId"><span>{{ copied ? t('common.copied') : t('session.actions.copy_id') }}</span><code>{{ sessionId?.slice(0, 8) }}</code></button>
          <button v-if="!archivedView && !currentSession?.archived_at && !focusedSubAgentId && !isReadOnlyObserverSession && !personalTeamBinding" type="button" class="toolbar-overflow-item" data-toolbar-action="resume" role="menuitem" @click="copyResumeCmd"><span>{{ resumeCopied ? t('session.actions.resume_toast') : t('session.actions.resume') }}</span><code>resume</code></button>
        </div>
      </div>

      <CodexQuota ref="codexQuota" variant="session" v-if="currentSessionAgent === 'codex' && currentSession?.control_mode === 'managed' && !focusedSubAgentId"
        :key="sessionId" :session-id="sessionId" :daemon-id="currentSession.daemon_id" :hostname="currentSession.hostname"
        :account-label="currentSession.codex_home_label" :daemon-online="currentSession.daemon_online" />
      <ZcodeQuota ref="zcodeQuota" variant="session" v-if="currentSessionAgent === 'zcode' && !focusedSubAgentId" :key="'zcode-quota-'+sessionId"
        :daemon-id="currentSession.daemon_id" :hostname="currentSession.daemon_alias || currentSession.hostname" :daemon-online="currentSession.daemon_online" />
      <!-- Messages -->
      <div v-if="visibleForks.length" class="session-forks">
        <div class="fork-links">
          <button v-for="link in visibleForks" :key="link.session_id" type="button"
            :title="link.session_id" @click="router.push('/session/' + encodeURIComponent(link.session_id))">
            {{ t(link.relation === 'origin' ? 'session.fork_origin' : 'session.fork_child') }}
            <code>{{ link.session_id.slice(0, 8) }}</code>
            <span>{{ sessionStatusLabel(link.status) }}</span> ›
          </button>
        </div>
        <p v-if="forkConflict" role="status">{{ t('session.fork_risk') }}</p>
      </div>
      <PilotReviews v-if="!accessDenied && !focusedSubAgentId && !cachePrivacyBlocked && !personalTeamBinding && connected && currentHostId"
        :origin="{session_id:sessionId,daemon_id:currentHostId}" :locale="locale==='en'?'en':'zh'" />
      <SessionOrigin :original="originDecision" :live-turn="latestRootStart?.turn_id" :fence="originalFence" :writable="!interactionCardsDisabled && !isUnmanagedReadOnlySession"
        :reading="readingOrigin" :offset="originOffset" @read="continuity.readWindow" @position="continuity.windowPosition" @changed="progress.changed"
        :from-progress="!!manualOrigin && evidenceFromProgress" v-if="originQuery && !accessDenied && !cachePrivacyBlocked && connected" :key="sessionId+originQuery+user?.id" :session="sessionId" :host="currentSession?.daemon_id" :query="originQuery" @close="closeOrigin" />
      <div class="chat-message-viewport">
      <button v-if="progressData && !focusedSubAgentId && !progressVisible" class="progress-jump" @click="jumpProgress()">{{t('continuity.progress')}} {{progressData.newer?'•':''}}</button>
      <div v-if="adoptionNotice" class="latest-refresh-feedback" role="status">{{ t('adoption.success') }}</div>
      <div v-else-if="latestNotice" class="latest-refresh-feedback" role="status">{{ t(latestNotice) }}</div>
      <SessionPromptAnchor :above-window="promptAboveWindow" :message="latestPrompt" :container="messagesEl" :context="loadKey" @navigate="beginPromptReading" />
      <div
        ref="messagesEl"
        class="chat-messages"
        :data-session="sessionId"
        :data-authorized="bindingFresh && !accessDenied && !isDisconnected"
        :data-visit="returnView?.ref"
        :data-loading="isLoading || isLoadingBackward || !!cachedHistory.length"
        :data-replay="replayReqId"
        :data-following="autoScroll"
        :style="{
          '--composer-float-clearance': `${messageBottomClearance}px`,
          '--read-cutoff': `${readCutoff}px`,
        }"
        @scroll="continuity.scrolling();onMessagesScroll()"
        @pointerdown.capture="continuity.interact" @keydown.capture="continuity.interact"
        @wheel.capture="continuity.gesture" @touchmove.capture="continuity.gesture"
        @wheel.passive="onHistoryWheel"
        @pointerdown.self="evidenceEntry = false; cachedReadingAnchor = undefined"
        @keydown.self="evidenceEntry = false"
        @touchstart.passive="onHistoryTouchStart"
        @touchend.passive="onHistoryTouchEnd"
      >
        <div v-if="!isComposerVisible" class="messages-bottom-spacer" aria-hidden="true"></div>
        <!-- Exit Banner -->
        <div v-if="status === 'exited'" class="banner banner-info" style="flex-shrink:0;">
          <svg class="banner-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>
          <span>{{ t('session.exited_banner') }}</span>
          <span v-if="exitReason" style="margin-left:4px;">· {{ exitReasonLabel(exitReason) }}</span>
          <button v-if="isDaemonOnline && !isReadOnlyObserverSession && !personalTeamBinding" class="btn btn-accent" style="margin-left:auto;padding:4px 12px;font-size:12px;" @click="focusResumeInput">Resume</button>
        </div>

        <!-- The composer or the read-only footer already announces disconnects. -->
        <!-- L1: send failed (ws not open at send time) -->
        <div v-if="sendError || interruptPendingDraft" class="banner banner-warning" style="flex-shrink:0;">
          <svg class="banner-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
          <span>{{ sendFailureKey ? t(sendFailureKey) : t('session.send_failed') }}</span>
          <button v-if="interruptPendingDraft && !personalTeamBinding" type="button" class="interrupt-pending-retry" @click="restoreInterruptPendingDraft">{{ t('common.retry') }}</button>
        </div>

        <div v-if="Object.keys(recoveredReceipts).length" class="mobile-history-feedback" role="status">
          <span v-for="(count, state) in recoveredReceiptCounts" v-show="count" :key="state">{{ t('session.recovered_' + state, { count }) }}</span>
          <details v-for="(state,id) in recoveredReceipts" :key="id" class="draft-copies">
            <summary>{{ t('session.original_request') }} · {{ String(id).slice(-8) }} · {{ t('session.delivery_' + (state==='rejected'?'failed':state)) }}</summary>
            <pre>{{ pendingDrafts.find(d=>d.request===id)?.text }}</pre>
            <small v-if="lastChecked[id]">{{ t('session.last_checked',{time:lastChecked[id]}) }}</small>
          </details>
          <button v-if="(recoveredReceiptCounts.unknown || recoveredReceiptCounts.conflict) && connected" type="button" @click="recoverSendReceipts">{{ t('session.check_receipt') }}</button>
        </div>
        <div v-if="cachedHistory.length" v-show="isSlowLoading || historyReadFailed" class="cache-preview-notice" role="status" data-testid="history-cache-preview">{{ t(historyReadFailed || isSlowLoading ? 'session.cache_failed' : 'session.cache_updating') }}</div>
        <!-- Timeline -->
        <div class="timeline" v-if="milestones.length > 0">
          <template v-for="(m, i) in milestones" :key="i">
            <div class="milestone">
              <div :class="['dot', m.state]"></div>
              <span :class="['label', m.state === 'current' || m.state === 'active' ? 'active' : '']">{{ m.label }}</span>
              <span class="time">{{ m.time }}</span>
            </div>
            <div v-if="i < milestones.length - 1" :class="['line', { done: m.state === 'active' }]"></div>
          </template>
        </div>

        <div
          v-if="isLoading && renderMessages.length === 0"
          class="session-history-loading"
          data-testid="session-history-loading"
          role="status"
          aria-live="polite"
        >
          <span class="session-history-spinner" aria-hidden="true"></span>
          <div class="session-history-loading-title">{{ t('session.loading_history') }}</div>
          <template v-if="isSlowLoading">
            <div class="session-history-loading-slow">{{ t('session.loading_slow') }}</div>
            <button
              type="button"
              class="session-history-retry"
              data-testid="session-history-retry"
              @click="retryHistory"
            >{{ t('common.retry') }}</button>
          </template>
        </div>

        <div v-if="!isLoading && !isLoadingBackward && (historyFeedback || (isMobile && hasMore) || historyReadFailed)" class="mobile-history-feedback" role="status">
          <span>{{ historyFeedback }}</span>
          <button v-if="hasMore && !historyReadFailed" type="button" @click="loadMoreMobileHistory">{{ t('attention.load_more') }}</button>
          <button v-else-if="historyFeedback" type="button" @click="retryHistory">{{ t('common.retry') }}</button>
        </div>
        <div v-if="taskSnapshotError" class="mobile-history-feedback" role="status" data-testid="task-snapshot-error">
          <span>{{ t('session.task_snapshot_failed') }}</span>
          <button type="button" @click="retryTaskSnapshot">{{ t('common.retry') }}</button>
        </div>
        <!-- Empty state when no messages -->
        <div v-if="!isLoading && renderMessages.length === 0 && !historyReadFailed" class="chat-empty-state">
          <svg class="empty-icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          <div class="empty-title">{{ chatEmptyTitle }}</div>
          <div class="empty-desc">{{ chatEmptyDesc }}</div>
        </div>

        <!-- Messages -->
        <SessionProgress v-if="progressData && returnView && !progressAnchor && !focusedSubAgentId"
            :key="returnView.ref" :data="progressData" :frozen="returnView.through" :live="!!connected && !personalTeamBinding && !returnView.team"
            :has-anchor="!!continuity.saved.value" :has-unread="!!unreadTarget" @open="openWorkEvidence"
            @left="continuity.jump(continuity.saved.value)" @first="continuity.jump(unreadTarget)"
            @latest="scrollToBottom" @update="extendProgress" />
        <div v-if="visibleReplies.before" class="reply-spacer" aria-hidden="true" :style="{height: visibleReplies.before + 'px'}"></div>
        <component v-for="(reply, index) in visibleReplies.visible" :key="replyNodeKey(reply)"
          :data-window-row="visibleReplies.active ? visibleReplies.start + index : undefined"
          :data-window-id="visibleReplies.active ? reply.id : undefined" :is="reply.kind === 'reply' ? 'article' : 'div'"
          :class="reply.kind === 'reply' ? 'unified-reply' : 'reply-message-entry'" :data-reply-id="reply.kind === 'reply' ? reply.id : undefined"
          :aria-label="reply.kind === 'reply' ? replyAgentLabel : undefined">
          <header v-if="reply.kind === 'reply'" class="reply-identity"><span class="reply-mark" aria-hidden="true">{{ replyAgentLabel.slice(0, 1) }}</span>{{ replyAgentLabel }}</header>
          <p v-if="reply.kind === 'reply' && reply.partial && hasMore" class="reply-partial">
            {{ t('session.reply_history_partial') }} ·
            <button type="button" :disabled="isLoading || isLoadingBackward" @click="loadMoreMobileHistory">{{ t('session.load_earlier') }}</button>
          </p>
        <div v-for="msg in visibleReplyParts(reply)" :key="messageNodeKey(msg)" class="session-timeline-entry"
             :class="{'reading-start':unreadTarget?.key && returnView?.read && (unreadTarget.key===(msg.reading_event_id || msg.event_id) || unreadTarget.key===msg.readingAlias)}"
             :data-history-message-id="msg.id" :data-reading-alias="msg.readingAlias" :data-reading-key="msg.reading_event_id || msg.event_id || undefined">
          <SessionProgress v-if="progressData && returnView && progressAnchor && msg.id===progressAnchor"
            :key="returnView.ref" :data="progressData" :frozen="returnView.through" :live="!!connected && !personalTeamBinding && !returnView.team"
            :has-anchor="!!continuity.saved.value" :has-unread="!!unreadTarget" @open="openWorkEvidence"
            @left="continuity.jump(continuity.saved.value)" @first="continuity.jump(unreadTarget)"
            @latest="scrollToBottom" @update="extendProgress" />
          <span v-if="unreadTarget?.key && returnView?.read && (unreadTarget.key===(msg.reading_event_id || msg.event_id) || unreadTarget.key===msg.readingAlias)" class="read-divider">{{ t('continuity.unread') }}</span>
          <div v-if="turnHeaderFor(msg)" class="turn-group-header" :data-turn-id="msg.turn_id" :data-turn-segment-id="turnHeaderFor(msg)?.id">

            <button v-if="turnHeaderFor(msg)?.auxiliary.length" type="button" class="turn-group-aux-toggle" :aria-expanded="isAuxiliaryExpanded(turnHeaderFor(msg)?.id)" :aria-label="t('workspace.turn_auxiliary_stream', {id:msg.turn_id})" @click="toggleAuxiliary(turnHeaderFor(msg)?.id)">{{ t('workspace.auxiliary_streams', {count:turnHeaderFor(msg)?.auxiliary.length || 0}) }}</button>
          </div>
          <template v-if="!isHiddenAuxiliary(msg) && !isToolGroupContinuation(msg) && !reasoningGroups.continuationHeads.has(String(msg.id))">
          <!-- User message (right bubble) -->
          <article v-if="msg.role === 'user'" class="session-message-row member" :data-user-message-id="String(msg.id)" tabindex="-1" :aria-label="t('team.me')"><div class="message-body">
          <MessageUser
            :content="messageDisplayContent(msg)"
            :data-delivery-status="msg.deliveryStatus || undefined"
          />
          <small v-if="msg.deliveryStatus || msg.deliveryDetail" class="message-delivery" role="status">
            <span v-if="msg.deliveryStatus">{{ t('session.delivery_' + msg.deliveryStatus) }}</span>
            <button v-if="['unknown','conflict'].includes(msg.deliveryStatus) && connected && receiptScope" type="button" class="btn-link" @click="recoverSendReceipts">{{ t('session.check_receipt') }}</button>
            <span v-if="lastChecked[msg.__msg_id] && ['unknown','conflict'].includes(msg.deliveryStatus)">{{ t('session.last_checked',{time:lastChecked[msg.__msg_id]}) }}</span>
            <span v-if="msg.deliveryDetail" >{{ msg.deliveryDetail }}</span>
            <button v-if="msg.deliveryStatus === 'failed' && msg.__skill_mention && !msg.__draft_restored && isComposerVisible" type="button" class="btn-link" :disabled="!!messageInput.trim()" @click="restoreRejectedSkillMention(msg, true)">{{ t('session.skill_mention_restore') }}</button>
          </small>

          </div></article>
          <!-- Agent text message -->
          <article v-else-if="msg.type === 'agent_text'" class="session-message-row reply-paragraph"><div class="message-body">
          <MessageAgent
            :content="messageDisplayContent(msg)"
            :show-label="false"
            :streaming="msg.streaming"
            :agent-type="focusedSubAgentId ? focusedSubAgentInfo?.agentType : currentSessionAgent"
          />

          </div></article>
          <div v-else-if="msg.type === 'cached_tool_group'" class="cached-tool-summary" :aria-label="t('session.cached_tool_details')">
            <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="3"/><path d="m5 7 3 3-3 3m5 0h5"/></svg>
            <div><strong>{{ t('session.tool_group_heading') }} <small>{{ msg.count }}</small></strong><span>{{ msg.tools.join(' · ') }} · {{ t('session.cached_tool_details') }}</span></div>
          </div>
          <OpenCodeReasoningCard
            v-else-if="msg.type === 'agent_reasoning'"
            :messages="reasoningGroups.groups.get(msg) || [msg]"
            :disclosure="reasoningState"
          />

          <!-- AskUserQuestion (question card, not a tool card) -->
          <QuestionCard
            v-else-if="msg.type === 'tool_call' && msg.tool === 'AskUserQuestion'"
            :message="msg"
          />

          <FileChangeCard
            v-else-if="msg.type === 'agent_file_change' && isMobile"
            :message="msg"
            @open-mobile="openFileChangeSheet(msg, $event)"
          />

          <!-- Tool call / subagent (full-width block) -->
          <DiffCard
            v-else-if="msg.type === 'tool_call' && isDiffTool(msg.tool)"
            :message="msg"
            @toggleExpand="msg.expanded = !msg.expanded"
            @toggleOutput="msg.outputExpanded = !msg.outputExpanded"
          />
          <SubAgentFoldGroup
            v-else-if="msg.type === 'subagent' && !focusedSubAgentId"
            :agent-id="msg.tool"
            :title="msg.title || msg.input"
            :desc="msg.input"
            :agent-type="msg.agentType || ''"
            :token-usage="msg.tokenUsage || childrenToken[msg.tool]"
            :messages="subagentMessages[msg.tool] || []"
            :show-tools="showToolCalls"
            :parent-title="sessionTitle || ''"
          />
          <ToolCallGroup
            v-else-if="toolGroupFor(msg)"
            :messages="toolGroupFor(msg) || [msg]"
            :session-id="cachedHistory.length ? '' : sessionId"
            :expanded="openToolGroups[msg.call_id]"
            @change-expanded="(value: boolean) => { if (msg.call_id) openToolGroups[msg.call_id] = value }"
          />
          <ToolCallCard
            v-else-if="msg.type === 'tool_call'"
            :session-id="cachedHistory.length ? '' : sessionId"
            :message="msg"
            @toggleExpand="msg.expanded = !msg.expanded"
            @toggleOutput="msg.outputExpanded = !msg.outputExpanded"
          />

          <OpenCodePartCard
            v-else-if="isOpenCodeStructuredType(msg.type)"
            :message="msg"
          />

          <!-- Error message (full-width block) -->
          <MessageError v-else-if="msg.type === 'error'" :content="msg.content || msg.error" />

          <div v-else-if="msg.type === 'agent_retry'" class="opencode-notice">
            {{ t('session.opencode_retry', { n: msg.attempt || 1 }) }}<span v-if="msg.error"> · {{ msg.error }}</span>
          </div>
          <div v-else-if="msg.type === 'agent_compaction'" class="opencode-notice">
            {{ t(msg.auto ? 'session.opencode_compaction_auto' : 'session.opencode_compaction') }}<span v-if="msg.overflow"> · {{ t('session.opencode_compaction_overflow') }}</span>
          </div>
          <div v-else-if="msg.type === 'session_model_changed'" class="model-switch-notice" role="status">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 1v6M12 17v6M4.22 4.22l4.24 4.24M15.54 15.54l4.24 4.24M1 12h6M17 12h6M4.22 19.78l4.24-4.24M15.54 8.46l4.24-4.24"/></svg>
            <span>{{ t(msg.effortOnly && currentSessionAgent === 'codex' ? 'session.model_picker.effort_changed' : 'session.model_changed') }}</span>
            <code>{{ msg.modelChange ? modelChangeSummary(msg.modelChange, currentSessionAgent === 'codex' ? pickerEffortLabel : undefined) : msg.content }}</code>
          </div>

          <!-- Command execution receipt -->
          <CommandReceiptCard v-else-if="msg.type === 'command_receipt'" :command="msg.command" :status="msg.receiptStatus" :message="msg.message" />

          <!-- Tool-use approval request (non-bypass sessions) -->
          <ApprovalCard
            :session-id="sessionId" :target-label="daemonName"
            v-else-if="msg.type === 'approval_request'"
            :data-request-id="msg.request_id"
            :data-status="msg.status"
            :message="msg"
            :supports-actions="interactionCapabilities.includes('permission_actions')"
            :trusted-policy="currentSessionCapabilities.includes('trusted_action_policy_v1')"
            :disabled="interactionCardsDisabled || blockedTurn(msg)"
            :disabled-reason="interactionDisabledReason(msg)"
            @respond="onApprovalRespond"
            @resync="resyncInteractionState"
          />

          <OpenCodeQuestionCard
            :session-id="sessionId" :target-label="daemonName"
            v-else-if="msg.type === 'question_request'"
            :data-request-id="msg.request_id"
            :data-status="msg.status"
            :message="msg"
            :disabled="interactionCardsDisabled || blockedTurn(msg)"
            :disabled-reason="interactionDisabledReason(msg)"
            @submit="onQuestionSubmit"
            @reject="onQuestionReject"
            @resync="resyncInteractionState"
          />

          <McpElicitationCard
            v-else-if="msg.type === 'mcp_elicitation_request'"
            :host="daemonName"
            :data-request-id="msg.request_id"
            :data-status="msg.status"
            :message="msg"
            :disabled="interactionCardsDisabled || blockedTurn(msg) || (msg.mcpServer === 'cua_repl' && !computerUseWritable)"
            :disabled-reason="interactionDisabledReason(msg)"
            @respond="onMcpElicitationRespond"
            @resync="resyncInteractionState"
          />

          <!-- PTY selection menu (host-hook confirmation, TUI prompt, etc.) -->
          <InteractiveChoiceCard
            v-else-if="msg.type === 'interactive_prompt'"
            :data-request-id="msg.request_id"
            :data-status="msg.status"
            :message="msg"
            :disabled="interactionCardsDisabled || blockedTurn(msg)"
            :disabled-reason="interactionDisabledReason(msg)"
            @respond="onChoiceRespond"
            @resync="resyncInteractionState"
          />
          <div v-else-if="msg.type !== 'turn_status' && msg.type !== 'agent_file_change'" class="turn-unknown-event">{{ msg.content || msg.error || msg.type }}</div>
          </template>
        </div>

          <span v-if="reply.kind==='reply' && isFileSession && !focusedSubAgentId" class="reply-files">
            <span v-for="file in sessionFiles.missing(reply.messages.find(m=>m.turn_id)?.turn_id,replyDisplayContent(reply))"
              :key="file.fileId" @click.prevent="sessionFiles.open(file.fileId,($event.target as HTMLElement).closest<HTMLElement>('[data-file]')!)"
              v-html="fileBadge(file,locale==='en').outerHTML" />
          </span>
          <ReplyFooter v-if="reply.kind === 'reply'" :live="isLatestReply(reply) && showExecutionMark && !focusedSubAgentId" :status="statusForReply(reply)" :content="replyDisplayContent(reply)"
            :duration="isLatestReply(reply) ? (isTurnWorking && turnStartTime !== null ? fmtDuration(turnElapsed) : lastTurnDuration !== null ? fmtDuration(lastTurnDuration) : undefined) : undefined"
            :ended-at="isLatestReply(reply) && completedBarVisible && completedTurnEndedAt ? t('session.ended_at', { time: formatDateTime(completedTurnEndedAt) }) : undefined"
            :usage="isLatestReply(reply) && lastAgentUsage?.output_tokens ? t('session.output_tokens', { n: fmtTokens(lastAgentUsage.output_tokens) }) : undefined"
            :can-retry="isLatestReply(reply) && !!reply.prompt?.turn_id && canInput && !isTurnWorking && !focusedSubAgentId" @retry="retryLastPrompt" />
        </component>
        <div v-if="visibleReplies.after" class="reply-spacer" aria-hidden="true" :style="{height: visibleReplies.after + 'px'}"></div>
        <!-- Turn status bar: lives inside the message stream (visually part of
             it), below the last message. Live timer while working; on completion
             shows total duration + output tokens + a copy button. -->
        <div v-if="!focusedSubAgentId && ((isTurnWorking && !replyRows.some(row => row.kind === 'reply' && isLatestReply(row))) || (completedBarVisible && !replyRows.some(row => row.kind === 'reply')))" class="turn-status-bar" :class="{ done: completedBarVisible }">
          <template v-if="isTurnWorking">
            <ExecutionMark v-if="showExecutionMark" />
            <span v-else class="status-dot working"></span>
            <span class="status-text">{{ t('session.creating') }}</span>
            <span v-if="turnStartTime !== null" class="status-timer">{{ fmtDuration(turnElapsed) }}</span>
          </template>
          <template v-else>
            <svg v-if="completedTurnStatus === 'completed'" class="status-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
            <span class="status-text">{{ completedTurnStatus === 'completed' ? t('session.completed') : t(completedTurnStatus === 'failed' ? 'session.execution_failed' : `workspace.${completedTurnStatus}`) }}</span>
            <span v-if="lastTurnDuration !== null" class="status-timer">{{ fmtDuration(lastTurnDuration) }}</span>
            <span v-if="lastAgentUsage?.output_tokens" class="status-tokens">{{ t('session.output_tokens', { n: fmtTokens(lastAgentUsage.output_tokens) }) }}</span>
            <button v-if="hasLastAgentReply" class="status-copy-btn" @click="copyLastReply">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              <span>{{ replyCopied ? t('common.copied') : t('common.copy') }}</span>
            </button>
            <button v-if="hasLastUserPrompt && canInput" class="status-copy-btn" @click="retryLastPrompt" :title="t('common.retry')">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
              <span>{{ t('common.retry') }}</span>
            </button>
            <span v-if="completedTurnEndedAt" class="status-ended-at" :title="completedTurnEndedAt">
              {{ t('session.ended_at', { time: formatDateTime(completedTurnEndedAt) }) }}
            </span>
          </template>
        </div>
        <SessionDocumentShelf
          v-if="!focusedSubAgentId && currentSessionAgent && !isFileSession"
          :documents="sessionDocuments"
          :list-status="sessionDocumentListStatus"
          @open="openSessionDocument"
          @refresh="refreshSessionDocuments"
        />
      </div>
      </div>

      <!-- Chat Input — unified container with embedded controls -->
      <div ref="composerEl" class="chat-input-area" :class="{ ended: !isComposerVisible, 'composer-focused': isInputFocused }">
        <!-- Scroll-to-bottom: absolute child of chat-input-area, floats above
             its top edge. Doesn't take up flex space in chat-messages. -->
        <Transition name="scroll-btn">
          <button v-if="messages.length > 0 && !autoScroll" class="scroll-to-bottom" :class="{ 'has-unread': hasUnreadReply }" :title="t(unreadApproval ? 'session.status.waiting_approval' : 'session.scroll_to_bottom')" @click="visitNewContent">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/></svg>
          <span v-if="unreadApproval">{{ t('session.status.waiting_approval') }}</span>
            <span v-else-if="hasUnreadReply">{{ t('session.reply_new_content') }}</span></button>
        </Transition>
        <ZcodeTaskProgress
          v-if="currentSessionAgent === 'zcode' && !isSubagent && !focusedSubAgentId && zcodeTodo"
          :key="sessionId" :plan="zcodeTodo" :connected="connected && !isDisconnected"
        />
        <InvocationDialog :value="invocationDialog" @close="invocationDialog=null" @choose="chooseInvocation" />
        <div v-if="catalogHint && (!isDisconnected || isComposerVisible)" class="invocation-hint" role="status">
          {{ catalogHint }}
          <button :disabled="!!catalogRequestId" @click="requestInvocations">{{ catalogRefreshLabel }}</button>
        </div>
        <div v-if="invocationError" class="invocation-hint" role="status">{{ invocationError }}</div>
        <div v-if="invocationSelection" class="invocation-hint">/{{ invocationSelection.name }} · {{ invocationSelection.display_path || invocationSelection.source }} <button :aria-label="t('workspace.clear_selection')" @click="invocationSelection=null">×</button></div>
        <div v-if="skillMentionError" class="invocation-hint" role="status">
          {{ skillMentionError }}
          <button v-if="skillMentionRefreshNeeded && !catalogHint" type="button" :disabled="!!catalogRequestId" @click="requestInvocations">{{ catalogRefreshLabel }}</button>
        </div>
        <div v-if="skillMentionSelection && isComposerVisible" class="invocation-hint" role="status">
          {{ t('session.skill_mention_selected', { name: skillMentionSelection.name }) }} · {{ skillMentionSelection.display_path || skillMentionSelection.source }}
        </div>
        <div v-if="canEndForSync" class="sync-history">
          <span>{{ t('sync.remoteHint') }}</span>
          <button type="button" class="sync-end" @click="endRemoteForSync">{{ t('sync.end') }}</button>
        </div>
        <div v-if="personalTeamBinding && !focusedSubAgentId" class="team-bound-notice">
          <span role="status">{{ t(personalTeamBinding.state === 'paused' ? 'session.team_binding_paused' : 'session.team_binding_active') }}</span>
        </div>
        <div v-else-if="stoppedAt" class="sync-history" role="status"><strong>{{ t('sync.stopped') }}</strong>
          {{ t('sync.last',{time:new Date(stoppedAt).toLocaleString()}) }}
        </div>
        <template v-else-if="isComposerVisible">
          <div v-if="!connected || isDisconnected || waitingForComposer" class="sync-state" :class="{'banner-warning':isDisconnected}" role="status">
            {{ t(!connected ? 'session.relay_offline' : isDisconnected ? 'session.daemon_offline' : 'session.confirm_control') }}
            · {{ lastSessionSync ? t('session.last_sync',{time:lastSessionSync}) : t('session.not_synced') }}
            <button v-if="!connected" type="button" @click="retryComposerConnection">{{ t('session.queue.refresh') }}</button>
          </div>
          <div v-if="draftStatus" class="sync-state" role="status">
            {{ t('session.draft_' + draftStatus) }}
            <button v-if="['local','sensitive'].includes(draftStatus) && messageInput.trim()" type="button" :disabled="draftBusy || !canInput" @click="sendMessage(true)">{{ t('session.send_unsaved') }}</button>
          </div>
          <details v-if="draftCopies.length" class="draft-copies">
            <summary>{{ t('session.unsent_copies',{count:draftCopies.length}) }}</summary>
            <div v-for="copy in draftCopies" :key="copy.version">
              {{ t(copy.reason ? 'session.draft_rejected' : 'session.draft_alternative') }}
              <small v-if="copy.savedAt">{{ new Date(copy.savedAt).toLocaleString() }}</small>
              <pre>{{ copy.text }}</pre>
              <button type="button" @click="copyDraft(copy)">{{ t(copiedDraft===copy.version ? 'common.copied' : 'session.draft_copy') }}</button>
              <button type="button" :disabled="draftBusy" @click="restoreDraftCopy(copy)">{{ t(messageInput ? 'session.replace_copy' : 'session.restore_copy') }}</button>
            </div>
          </details>
          <div v-if="requiredSkill && !skillMentionSelection" class="sync-state">{{ t('session.skill_mention_refresh_needed') }}</div>
          <div v-if="syncBlocked" class="sync-blocked" role="alert">{{ t('sync.resumeLimit') }}
            <SessionSyncControl origin="resume" />
          </div>
          <div v-if="stopRecord" class="invocation-hint" role="status">
            <span>{{ stopRecord.target.slice(-8) }} · {{ t(stopRecord.outcome) }}</span>
            <span v-if="stopRecord.hold"> · {{ t(stopRecord.hold,{count:stopRecord.remaining}) }}</span>
            <button v-if="stopRecord.pending" type="button" :disabled="!connected" @click="checkStop">{{ t('session.check_receipt') }}</button>
          </div>
          <div v-if="queueDraft && steerAdvertised && !supportsSteer" class="invocation-hint" role="status">
            {{ t(!lookupSupported ? 'session.queue.verify_relay' : !currentSessionCapabilities.includes('input_receipt_v2') ? 'session.queue.verify_host' : 'session.queue.target') }}
            <button type="button" :disabled="!connected" @click="checkSteer">{{ t('session.queue.refresh') }}</button>
          </div>
          <div v-if="queueEnabled && (queueItems.length || queueError || queuePending || missingQueue.length)" class="followup-queue">
            <div v-if="queueError" role="status">{{ t(queueError) }}
              <button type="button" @click="refreshQueue">{{ t('session.queue.refresh') }}</button>
            </div>
            <span v-else-if="queuePending" role="status">{{ t('session.queue.checking') }}</span>
            <details v-for="d in missingQueue" :key="d.request" class="draft-copies">
              <summary>{{ t(d.kind==='steer'?'session.queue.now':'session.queue.add') }} · {{ d.item?.slice(-8) }} · {{ t('session.queue.checking') }}</summary>
              <pre>{{ d.text }}</pre>
              <button type="button" @click="refreshQueue">{{ t('session.check_receipt') }}</button>
            </details>
            <div v-if="queueBlocked && queueItems.length"  class="queue-line">
              <span>{{ t(queueBlocked === 'execution_unresolved' ? 'session.queue.unknown' : 'session.queue.held') }}</span>
              <button type="button" :disabled="!queueCanResume" @click="submitQueue('resume')">{{ t('session.queue.resume') }}</button>
            </div>
            <div v-for="(item,index) in queueItems" :key="item.id" class="queue-line">
              <span class="queue-content" :title="item.content">{{ t(item.state === 'pending' ? 'session.queue.pending' : item.state === 'failed' ? 'session.queue.not_started' : 'session.queue.checking') }} · {{ item.content }}</span>
              <template v-if="item.state === 'pending'">
                <button v-if="supportsSteer" type="button" :disabled="!canSteerNow" @click="submitQueue('steer',{item_id:item.id})">{{ t('session.queue.now') }}</button>
                <button v-if="queueItems.slice(0,index).some(i => i.state === 'pending')" type="button" :disabled="!queueReady" :aria-label="t('session.queue.up')" @click="moveQueuedItem(item.id,-1)">↑</button>
                <button v-if="queueItems.slice(index+1).some(i => i.state === 'pending')" type="button" :disabled="!queueReady" :aria-label="t('session.queue.down')" @click="moveQueuedItem(item.id,1)">↓</button>
              </template>
              <button v-if="['pending','failed'].includes(item.state)" type="button" class="queue-cancel" :disabled="!queueReady" :aria-label="t('session.queue.remove')" @click="submitQueue('cancel',{item_id:item.id})">×</button>
            </div>
          </div>
          <div class="chat-input-container" :class="{ focused: isInputFocused, 'has-steer': queueDraft && supportsSteer, 'composer-pending': composerAccess === 'pending' }" @transitionend.self="handleComposerTransitionEnd">
            <!-- Slash command popover -->
            <CommandPopover
              v-if="showPopover"
              :commands="filteredCommands"
              :active-index="selectedIndex"
              :filter="invocationEnabled ? invocationFilter : undefined"
              @filter="invocationFilter=$event;selectedIndex=0"
              @refresh="requestInvocations"
              @select="applyCommand"
              @hover="selectedIndex = $event"
            />
            <CommandPopover
              v-else-if="showSkillMentionPopover"
              skill-mentions
              :commands="filteredSkillMentions"
              :active-index="skillMentionIndex"
              @select="applySkillMention"
              @hover="hoverSkillMention"
            />
            <!-- Drag handle to resize textarea height (sits above the textarea;
                 follows the container's top edge as the height changes) -->
            <div class="textarea-resize-handle" @mousedown="startResize"></div>

            <!-- Textarea (multi-line) -->
            <textarea
              v-model="messageInput"
              class="chat-textarea"
              :aria-label="t(isMobile ? 'session.input_send_mobile' : 'session.input_send')"
              :aria-controls="showSkillMentionPopover ? 'codex-skill-mentions' : undefined"
              :aria-autocomplete="showSkillMentionPopover ? 'list' : undefined"
              :aria-activedescendant="showSkillMentionPopover && skillMentionIndex >= 0 ? 'codex-skill-mention-' + skillMentionIndex : undefined"
              :style="{ height: composerTextareaHeight + 'px' }"
              :placeholder="composerAccess === 'pending' ? '' : isPendingSession ? t('session.input_creating') : queueWorking ? t('session.queue.placeholder') : (isDaemonSession && isTerminalStatus ? t('session.input_resume') : t(isMobile ? 'session.input_send_mobile' : 'session.input_send'))"
              @keydown="onInputKeydown"
              @input="updateSkillCaret"
              @select="updateSkillCaret"
              @click="updateSkillCaret"
              @keyup="updateSkillCaret"
              @compositionstart="skillMentionComposing = true"
              @compositionend="finishSkillComposition"
              @focus="handleComposerFocus"
              @blur="handleComposerBlur"
              :disabled="!composerState.editable || isPendingSession"
              ref="inputEl"
              :rows="isMobile ? 1 : 3"
            ></textarea>

            <!-- Bottom control row -->
            <div class="input-controls" :class="{ 'waiting-for-control': waitingForComposer }">
              <div v-if="waitingForComposer" class="composer-wait">
                <span role="status" aria-live="polite" aria-atomic="true">{{ composerWaitStage === 'quiet' ? '' : t(composerWaitStage === 'retry' ? 'session.composer_still_connecting' : 'session.composer_connecting') }}</span>
                <button v-if="composerWaitStage === 'retry'" type="button" @pointerdown="preserveComposerFocus" @click="retryComposerConnection">{{ t('session.composer_retry') }}</button>
              </div>
              <!-- Left: permission mode dropdown -->
              <div :inert="waitingForComposer" class="perm-dropdown" ref="permDropdownEl">
                <button class="perm-trigger" @click="showPermMenu = !showPermMenu" :disabled="!permissionCanChange" :title="t(currentPermLabel)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                  <span class="perm-label">{{ pendingPermission ? t('session.permission.pending') : t(currentPermLabel) }}</span>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 9l6 6 6-6"/></svg>
                </button>
                <Transition name="perm-menu">
                  <div v-if="showPermMenu" class="perm-menu">
                    <button v-for="m in runtimePermissionOptions" :key="m.value" :disabled="m.disabled"
                      :class="['perm-menu-item', { active: currentPermissionValue === m.value }]"
                      @click="requestPermission(m.value); showPermMenu = false">
                      <span class="perm-menu-copy"><span class="perm-menu-name">{{ t(m.titleKey) }}</span><small>{{ t(m.descriptionKey) }}</small></span>
                      <svg v-if="currentPermissionValue === m.value" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>
                    </button>
                  </div>
                </Transition>
                <span v-if="permissionError" class="permission-error">{{ permissionError }}</span>
              </div>

              <!-- Session metadata: model + context usage -->
              <div :inert="waitingForComposer" class="input-meta">
                <SessionAgentPicker
                  v-if="showSessionAgentPicker"
                  :agents="sessionAgents"
                  :current-agent="currentOpenCodeAgent"
                  :loading="sessionAgentsLoading"
                  :error="sessionAgentError"
                  :disabled="sessionAgentDisabled"
                  :submitting="sessionAgentSubmitting"
                  @select="requestSessionAgentSwitch"
                  @retry="requestSessionAgents"
                />
                <DSHModelSettings v-if="currentSessionAgent === 'dsh'"
                  :models="dshModels" :model="currentModel" :effort="currentEffort"
                  :disabled="dshSettingsDisabled" :disabled-reason="dshSettingsDisabledReason"
                  :pending="!!dshSettingsPending" :error="dshSettingsError"
                  @select="changeDSHModel" />
                <CodexModelPicker v-if="hasCodexModelPicker" ref="codexModelPicker" :key="modelPickerScope"
                  :session-id="sessionId" :model="currentModel" :effort="currentEffort"
                  :disabled="!canChangeCodexModel" :disabled-reason="modelPickerDisabledReason" :send="send" @confirmed="confirmCodexModel" />
                <span v-else-if="currentModel && currentSessionAgent !== 'dsh'" class="model-pill" :title="t('session.current_model') + ': ' + currentModel">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 1v6M12 17v6M4.22 4.22l4.24 4.24M15.54 15.54l4.24 4.24M1 12h6M17 12h6M4.22 19.78l4.24-4.24M15.54 8.46l4.24-4.24"/></svg>
                  <span class="model-name">{{ currentModel }}</span>
                </span>

                <div v-if="contextTokens" class="ctx-indicator" :title="contextTooltip">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
                  <span class="ctx-value">{{ contextTokens }}</span>
                </div>
              </div>

              <div class="input-actions">
                <button v-if="queueDraft && supportsSteer" type="button" class="steer-btn"
                  :disabled="!canSteerNow" @pointerdown="preserveComposerFocus" @click="submitFollowup(true)">{{ t('session.queue.now') }}</button>
                <button v-if="!composerState.sendEnabled || !composerTurnActive || queueDraft || (isManagedOpenCode && messageInput.trim())" class="action-btn send-btn" :class="{'queue-action': queueDraft}"
                  @pointerdown="preserveComposerFocus"
                  @click="sendMessage()"
                  :aria-label="t(queueLabel)"
                  :disabled="draftBusy || draftStatus==='sensitive' || !composerState.sendEnabled || isPendingSession || !messageInput.trim() || !!queuePending?.content || (queueDraft && !queueReady)"
                  :title="t(queueLabel)">
                  <span v-if="queueDraft">{{ t('session.queue.add') }}</span>
                  <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>
                </button>

                <!-- Stopping and ending a process are distinct, separately confirmed actions. -->
                <button v-if="composerTurnActive && composerState.sendEnabled" class="action-btn stop-btn" :class="{ escalated: stopEscalated }"
                  @pointerdown="preserveComposerFocus"
                  @click="interruptSession"
                  :aria-label="stopLabel"
                  :disabled="!composerState.sendEnabled || stopPending"
                  :title="isDisconnected ? t('session.daemon_offline') : stopLabel">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                </button>
                <button v-if="!isCodexStop && stopEscalated && composerTurnActive" type="button"
                  class="btn-link force-stop" :disabled="!composerState.sendEnabled || stopPending" @click="confirmForceStop">
                  {{ t('session.force_stop') }}
                </button>
                <!-- 停止操作错误提示:relay 返回 daemon_unreachable/session_not_found
                     时显示,3.5s 自动消失,不写入消息流。 -->
                <Transition name="fade">
                  <span v-if="stopError" class="stop-error-hint" role="status">{{ stopError }}</span>
                </Transition>
              </div>
            </div>
          </div>
        </template>
        <div v-else-if="isDisconnected" class="host-offline-notice banner-warning" role="status" aria-live="polite">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.29 3.86 1.82 18A2 2 0 0 0 3.53 21h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>
          <span>{{ catalogConnection === 'unconfirmed' ? t('session.catalog_check_unconfirmed') : t('session.host_offline_notice') }}</span>
          <CodexModelPicker v-if="hasCodexModelPicker" disabled :disabled-reason="t('session.daemon_offline')" :session-id="sessionId"
            :model="currentModel" :effort="currentEffort" :send="send" />
          <button v-if="catalogHint" class="btn" :disabled="!!catalogRequestId" @click="requestInvocations">{{ catalogRefreshLabel }}</button>
        </div>
        <div v-else-if="isSubagent || focusedSubAgentId" class="readonly-hint">{{ t('session.subagent_readonly') }}</div>
        <SessionAdoptionNotice v-else-if="adoptionScope && !adoptionDenied"
          :key="adoptionScope" :state="adoptionState" :actions="adoptionActions" :archive-changed="adoptionReceipt?.archive_changed"
          :start-paused="adoptionReceipt?.start_enabled === false" :confirming="adoptionConfirm" @confirm="adoptionConfirm=$event" @act="issueAdoption" @focus-history="focusAdoptedHistory" />
        <div v-else-if="isUnmanagedReadOnlySession" class="unmanaged-readonly-notice" role="note">
          <span class="unmanaged-readonly-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>
          </span>
          <span class="unmanaged-readonly-copy">
            <span class="unmanaged-readonly-heading">
              <strong>{{ t('session.unmanaged_readonly_title') }}</strong>
              <small>{{ t('session.unmanaged_readonly_badge') }}</small>
            </span>
            <span class="unmanaged-readonly-description">{{ unmanagedReadOnlyDescription }}</span>
          </span>
          <span class="unmanaged-readonly-agent">{{ unmanagedReadOnlyAgent }}</span>
        </div>
        <div v-else class="ended-text">{{ t('session.ended') }}</div>
      </div>
      </template><!-- /v-else hasNoSessions -->
    </div>
    <PlanSidePanel
      v-if="currentPlan && planPanelOpen && !focusedSubAgentId && !isMobile"
      :plan="currentPlan"
      :connected="connected !== false"
      @close="closePlanPanel"
    />
    <ActionList
      v-if="fileChangeMessages.length && fileChangePanelOpen && !focusedSubAgentId"
      :title="fileChangeButtonLabel"
      :close-label="t('session.file_change_close')"
      :width="1000"
      @close="closeFileChangePanel"
    >
      <section class="file-change-side-panel" role="region" :aria-label="fileChangeButtonLabel">
        <p class="file-change-panel-summary">{{ t('session.file_change_loaded_scope') }} · +{{ fileChangeAdditions }} −{{ fileChangeDeletions }}</p>
        <div class="file-change-panel-list">
          <FileChangeCard
            v-for="message in (fileChangeSummary ? [fileChangeSummary] : [])"
            :key="message.id"
            :message="message"
            @open-mobile="openFileChangeSheet(message, $event)"
          />
        </div>
      </section>
    </ActionList>
    <DeleteProjectAction v-if="deletingProject" :project="deletingProject" @close="deletingProject = null" @refresh="refreshProjects" />
    <RenameProjectAction v-if="editingProject" :project="editingProject" @close="editingProject = null" @saved="refreshProjects" />
    <FileChangeBottomSheet
      v-if="mobileFileChange"
      :message="mobileFileChange"
      :return-focus-to="fileChangeOpener"
      @close="closeFileChangeSheet"
    />
  </div>

  <NewSessionDialog
    v-if="showNewSession"
    :daemons="daemonList"
    :preSelectedDaemonId="selectedHostId"
    :project-id="newSessionProjectId"
    @close="showNewSession = false; newSessionProjectId = null"
  />
  <CommandHelpModal
    v-if="showHelpModal"
    :commands="availableCommands"
    @close="showHelpModal = false"
  />
  <SessionFilePreview v-if="selectedFile" :key="selectedFile.fileId" :file="selectedFile"
    :retry="sessionFiles.retry" @close="sessionFiles.close" />
  <SessionDocumentViewer
    :viewer="sessionDocumentViewer"
    :html-rendering="sessionDocumentHtmlRendering"
    :compact="isMobile"
    :return-focus-to="sessionDocumentOpener"
    @close="closeSessionDocument"
    @download="downloadSessionDocument"
  />
  <SessionHandoff v-if="mobileOrigin && mobileHandoff.client" :client="mobileHandoff.client" :origin="mobileOrigin" @close="mobileHandoff.close" />
</template>

<script setup lang="ts">
import { fmtDuration } from '../utils/executionDuration'
import { useSessionIdCopy } from '../composables/useSessionIdCopy'
import { personalReadCache } from '../services/personalReadCache'
import { forgetReceipts, moveReceipts, pendingReceiptIds, rememberReceipt } from '../services/sessionReceiptJournal'
import { isInProgressStatus, useStableSessionEntries } from '../composables/useStableSessionEntries'
import { getSessionMessageReceipts, type SessionReceiptStatus } from '../services/sessionOrganization'
import { useReplyWindow } from '../composables/useReplyWindow'
import { HistoryPageCapture, extendWarmPages, type HistoryPage, type WarmHistory } from '../utils/warmHistory'
import { codexReplyRows, navigationSessions, historyPreview, restoreCodexPreviewRows, cacheReadDenied } from '../services/sessionCacheProjection'
import ShareLinkDialog from '../components/sharing/ShareLinkDialog.vue'
import InvocationDialog from '../components/InvocationDialog.vue'
import { searchInvocationItems, searchInvocations, completeInvocation } from '../utils/invocations'
import { skillMentionAtCaret, skillMentionItems, skillMentionNames, type SkillMentionItem } from '../utils/skillMentions'
import SessionAdoptionNotice from '../components/session/SessionAdoptionNotice.vue'
import { useSessionMessageQueue } from '../composables/useSessionMessageQueue'
import { useSessionAdoption } from '../composables/useSessionAdoption'
import SessionFullscreenToggle from '../components/session/SessionFullscreenToggle.vue'
import type { ComputedRef } from 'vue'
import { ref, computed, onMounted, onBeforeUnmount, onUnmounted, nextTick, watch, provide } from 'vue'
import CreateProjectControl from '../components/CreateProjectControl.vue'
import ActionList from '../components/ActionList.vue'
import DeleteProjectAction from '../components/DeleteProjectAction.vue'
import RenameProjectAction from '../components/RenameProjectAction.vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { normalizeEffort, shouldShowEffort } from '../utils/effort'
import SessionSyncControl from '../components/session/SessionSyncControl.vue'
import { useQuota } from '../composables/useQuota'
import NewSessionDialog from '../components/NewSessionDialog.vue'
import { useWebSocket } from '../composables/useWebSocket'
import { formatRelativeTime } from '../composables/useRelativeTime'
import { mergeLocalCommands, POCKETCTL_LOCAL_COMMANDS } from '../utils/commands'
import { mergeRevisionedPart } from '../utils/opencodePartMerge'
import { mergeStructuredPart, type OpenCodeStructuredType } from '../utils/opencodeStructuredMerge'
import { reconcileUnresolvedTools } from '../utils/toolState'
import SessionActions from '../components/SessionActions.vue'
import SessionHandoff from '../components/SessionHandoff.vue'
import { useMobileHandoff } from '../composables/useMobileHandoff'
import SessionPinBadge from '../components/SessionPinBadge.vue'
import AgentBadge from '../components/AgentBadge.vue'
import CommandPopover from '../components/CommandPopover.vue'
import SessionAgentPicker from '../components/SessionAgentPicker.vue'
import DSHModelSettings from '../components/DSHModelSettings.vue'
import CodexModelPicker from '../components/CodexModelPicker.vue'
import { codexEffortLabel, modelChangeSummary } from '../utils/codexModelSettings'
import CommandReceiptCard from '../components/CommandReceiptCard.vue'
import CommandHelpModal from '../components/CommandHelpModal.vue'
import MessageUser from '../components/messages/MessageUser.vue'
import SessionPromptAnchor from '../components/messages/SessionPromptAnchor.vue'
import { latestSentPrompt } from '../utils/sessionPrompt'
import ExecutionMark from '../components/messages/ExecutionMark'
import ReplyFooter from '../components/messages/ReplyFooter.vue'
import { associateReplyRetries, projectReplies, replyText, replyStatus, type ReplyGroup } from '../utils/replyProjection'
import { agentReplyLabel } from '../utils/agentDisplay'
import { cleanWithSessionDiagrams } from '../utils/markdownRenderer'
import MessageAgent from '../components/messages/MessageAgent.vue'
import MessageError from '../components/messages/MessageError.vue'
import { useLocale } from '../composables/useLocale'
import ToolCallCard from '../components/messages/ToolCallCard.vue'
import ToolCallGroup from '../components/messages/ToolCallGroup.vue'
import QuestionCard from '../components/messages/QuestionCard.vue'
import ApprovalCard from '../components/messages/ApprovalCard.vue'
import { trustedApprovalActions } from '../utils/trustedApprovalActions'
import OpenCodeQuestionCard from '../components/messages/OpenCodeQuestionCard.vue'
import { useComputerUseDiagnostics } from '../composables/useComputerUseDiagnostics'
import ComputerUseStatus from '../components/messages/ComputerUseStatus.vue'
import { computerUseSummary, mergeMcpResolution, toolOutcome } from '../utils/computerUse'
import McpElicitationCard from '../components/messages/McpElicitationCard.vue'
import OpenCodeReasoningCard from '../components/messages/OpenCodeReasoningCard.vue'
import OpenCodePartCard from '../components/messages/OpenCodePartCard.vue'
import InteractiveChoiceCard from '../components/messages/InteractiveChoiceCard.vue'
import DiffCard from '../components/messages/DiffCard.vue'
import FileChangeCard from '../components/messages/FileChangeCard.vue'
import FileChangeBottomSheet from '../components/messages/FileChangeBottomSheet.vue'
import SubAgentFoldGroup from '../components/messages/SubAgentFoldGroup.vue'
import { buildResumeCommand } from '../utils/resumeCommand'
import { isReadOnlyObserverAgent } from '../utils/observerSession'
import { resolveAgentTarget } from './classifyByAgent'
import { formatToolInput } from '../utils/toolDisplay'
import { isDiffTool } from '../utils/diffRender'
import { groupReasoning, prependStreamHistory, reasoningDisclosure } from '../utils/reasoningGrouping'
import { buildToolCallGrouping } from '../utils/toolGrouping'
import { formatTokenCount } from '../utils/tokenFormat'
import { agentDisplayName } from '../utils/agentDisplay'
import { useSessionRename } from '../composables/useSessionRename'
import type { CommandItem } from '../composables/useWebSocket'
import { canControlOpenCodeInteractions, isManagedOpenCodeSession, normalizeSessionAgents, resolveInteractionRequest, sessionAgentSwitchDisabled, shouldShowSessionAgentPicker, upsertInteractionRequest, type SessionAgentOption } from '../types/opencode-interactions'
import { expandCodexPreset, permissionOptions, permissionTitleKey, type AgentType, type ClaudeMode, type PermissionConfig } from '../types/permission'
import '../assets/session-reading-layout.css'
import { useVisualViewport } from '../composables/useVisualViewport'
import { useResponsiveLayout } from '../composables/useResponsiveLayout'
import { useSessionHeader } from '../composables/useSessionHeader'
import { normalizeRequestId, scrollToRequest } from '../utils/requestDeepLink'
import { resolveInteractionReadiness, type InteractionConnectivity } from '../composables/useInteractionReadiness'
import { sessionComposerAccess, takeComposerSelection } from '../utils/sessionComposerPolicy'
import { ContentStreamAssembler, contentStreamDisplayId, findStreamMessage, isReplayPrefix, replacedCodexToolStreamId } from '../utils/contentStream'
import { createLiveSessionEventBatcher } from '../utils/liveSessionEventBatcher'
import { ReplaySessionTrustBuffer, type ReplaySessionTrustContext } from '../utils/replaySessionTrust'
import CodexQuota from '../components/session/CodexQuota.vue'
import ZcodeQuota from '../components/session/ZcodeQuota.vue'
import { useAgentPlanProgress } from '../composables/useAgentPlanProgress'
import ZcodeTaskProgress from '../components/plan/ZcodeTaskProgress.vue'
import PlanSidePanel from '../components/plan/PlanSidePanel.vue'
import { completedPlanItemCount } from '../utils/agentPlanMerge'
import { createAgentFileChangeReducer, summarizeFileChanges, type AgentFileChangeMessage } from '../utils/agentFileChange'
import { projectTurns, TurnSegmentCollapseRegistry, TurnSegmentIdentityRegistry } from '../utils/turnProjection'
import { isKnownNonTimelineControlEvent, knownNonTimelineControlEventTypes, unknownTimelineEventIdentity } from '../utils/timelineEventRegistry'
import { createClientId } from '../utils/clientId'
import { readMobileToolVisibility, saveMobileToolVisibility, showsMobileMessage } from '../utils/mobileToolVisibility'
import { HistoryViewportFillCoordinator, shouldStartHistoryResizeFill } from '../utils/historyViewportFill'
import { useCodexFiles } from '../composables/useCodexFiles'
import SessionFilePreview from '../components/session-documents/SessionFilePreview.vue'
import { fileBadge } from '../utils/codexFiles'
import SessionDocumentShelf from '../components/session-documents/SessionDocumentShelf.vue'
import SessionDocumentViewer from '../components/session-documents/SessionDocumentViewer.vue'
import { sessionDocumentLinkKey } from '../utils/sessionDocumentLinks'
import { useSessionDocuments } from '../composables/useSessionDocuments'
import { useAuth } from '../composables/useAuth'
import { storeStopIntent,readStopIntent } from '../services/sessionReceiptJournal'
import { draftScope, draftStore } from '../services/sessionDraftStore'
import { mergeReceipt, type Delivery } from '../services/inputReceipt'
import { usePersonalDraft } from '../composables/usePersonalDraft'
import SessionProgress from '../components/SessionProgress.vue'
import {useWorkProgress,type Decision,type WorkEntry} from '../composables/useWorkProgress'
import { useSessionContinuity } from '../composables/useSessionContinuity'
import { getRelayOrigin, getRelayWs } from '../composables/useEnv'
import SessionScopeSwitcher from '../components/session/SessionScopeSwitcher.vue'
import TeamSessionBrowser from '../components/session/TeamSessionBrowser.vue'
import { listTeams } from '../services/teamClient'
import type { TeamSummary } from '../types/team'
import { useTeamAccess } from '../composables/useTeamAccess'
import { useScopedSessionDraft, type SessionScope } from '../composables/useScopedSessionState'
import {useAttentionInbox} from '../composables/useAttentionInbox'
import {executionStatus,originalAtDisconnect,type ExecutionIdentity,type MetaEvidence} from '../utils/executionSnapshot'
import PilotReviews from '../components/PilotReviews.vue'
import SessionOrigin from '../components/SessionOrigin.vue'
import { organizationRequest, listProjects, reorderProjects, listOrganizedSessions, moveSession, reorderSession, markSessionSeen, getSessionSummary, type SessionProject, type OrganizedPage } from '../services/sessionOrganization'
import { fetchSessionDocumentDownload, type SessionDocumentMetadata } from '../services/sessionDocuments'

const { renamingId, renameInput, startRename, commitRename, cancelRename } = useSessionRename()

const route = useRoute()
const router = useRouter()
useVisualViewport()
const { isMobile } = useResponsiveLayout()
const mobileShowToolCalls = ref(readMobileToolVisibility())
const showToolCalls = computed(() => !isMobile.value || mobileShowToolCalls.value)

const { setSessionHeader, clearSessionHeader } = useSessionHeader()
const { connect, send, sendUserMessage, onEvent, connected, reconnecting, connecting } = useWebSocket()
const { t, locale } = useLocale()
const showShareManager=ref(false)
const { user } = useAuth()

const sessionId = computed(() => String(route.params.id || 'default'))
provide(sessionDocumentLinkKey, path => router.resolve({ name: 'session-document-link', params: { id: sessionId.value } }).href + '#path=' + encodeURIComponent(path))
const returnTeamSessionID = computed(() => typeof route.query.return_team_session === 'string' ? route.query.return_team_session : '')
const returnTeamID = computed(() => typeof route.query.team === 'string' ? route.query.team : '')
const sessionScope = computed<SessionScope>(() => ({ type: 'personal' }))
type PersonalTeamBinding = {
  state: 'active' | 'paused' | 'restricted'
  target: { team_id: string; team_session_id: string } | null
}
const personalTeamBinding = ref<PersonalTeamBinding | null>(null)
type ForkRelation = { session_id: string; relation: 'origin' | 'fork'; status: string; same_cwd: boolean }
const forkRelations = ref<ForkRelation[]>([])
const teamReturnRoute = computed(() => {
  const binding = personalTeamBinding.value
  const origin = returnTeamID.value && returnTeamSessionID.value
    ? { team_id: returnTeamID.value, team_session_id: returnTeamSessionID.value } : null
  if (binding && (!binding.target || binding.state === 'restricted')) return null
  if (binding?.target && origin &&
      (binding.target.team_id !== origin.team_id || binding.target.team_session_id !== origin.team_session_id)) return null
  const target = binding?.target ?? origin
  if (!target) return null
  return { name: 'team-session', params: { teamId: target.team_id, id: target.team_session_id }, query: { from_native: '1' } }
})
let bindingGeneration = 0
let pendingSummary: { id: string; generation: number; promise: ReturnType<typeof getSessionSummary> } | null = null
function readPersonalSessionSummary(id: string) {
  if (pendingSummary?.id === id && pendingSummary.generation === bindingGeneration) return pendingSummary.promise
  const promise = getSessionSummary(id).finally(() => {
    if (pendingSummary?.promise === promise) pendingSummary = null
  })
  pendingSummary = { id, generation: bindingGeneration, promise }
  return promise
}
// A current summary is the source of personal-vs-Team ownership. Replayed
// history and presentation hints alone cannot authorize a new command.
const confirmedBinding = ref('')
const bindingCheck = ref<{id:string,at:Date}>()
const bindingFresh = computed(() => !user.value?.id || confirmedBinding.value === sessionId.value)
async function refreshTeamBinding(): Promise<boolean> {
  const id = sessionId.value
  if (id === 'default' || id.startsWith('pending-')) return false
  const generation = bindingGeneration
  try {
    const summary = await readPersonalSessionSummary(id)
    if (generation !== bindingGeneration || sessionId.value !== id || summary?.session_id !== id) return false
    forkRelations.value = Array.isArray(summary.fork_relations) ? summary.fork_relations : []
    // Legacy summaries and WebSocket history are not evidence of an unbind.
    if (!Object.prototype.hasOwnProperty.call(summary, 'team_binding')) return false
    personalTeamBinding.value = summary.team_binding
    bindingCheck.value = {id,at:new Date()}
    checkFailed.value=false
    confirmedBinding.value = id
    return true
  } catch {
    if (generation === bindingGeneration) {
      checkFailed.value=true
      confirmedBinding.value = ''
      forkRelations.value = []
    }
    if (generation === bindingGeneration && personalTeamBinding.value) personalTeamBinding.value = { state: 'restricted', target: null }
    return false
  }
}
function handleTeamBindingRejection() {
  bindingGeneration++
  personalTeamBinding.value = { state: 'restricted', target: null }
  void refreshTeamBinding()
}
async function returnToTeamSession() {
  const destination = teamReturnRoute.value
  const source = sessionId.value
  if (!destination) return
  if (personalTeamBinding.value && (!await refreshTeamBinding() || !personalTeamBinding.value?.target)) return
  const current = teamReturnRoute.value
  if (sessionId.value === source && current?.params.teamId === destination.params.teamId && current.params.id === destination.params.id) {
    void router.push(current)
  }
}
const browseScope = ref<SessionScope>({type:'personal'})
const browseTeams = ref<TeamSummary[]>([])
const teamAccess = useTeamAccess()
watch([teamAccess.enabled, teamAccess.denied, () => user.value?.id], async ([enabled, denied], previous, cleanup) => {
  let stale=false;cleanup(()=>{stale=true})
  if(!enabled) {if(denied || !user.value?.id || previous?.[2] !== user.value?.id) {browseTeams.value=[];browseScope.value={type:'personal'}};return}
  try {const teams=await listTeams();if(!stale)browseTeams.value=teams} catch {if(!stale)browseTeams.value=[]}
},{immediate:true})

const sessionDocumentState = useSessionDocuments(sessionId)
const {
  documents: sessionDocuments,
  htmlRendering: sessionDocumentHtmlRendering,
  listStatus: sessionDocumentListStatus,
  viewer: sessionDocumentViewer,
  refresh: refreshSessionDocuments,
} = sessionDocumentState
const sessionDocumentOpener = ref<HTMLElement | null>(null)

function openSessionDocument(document: SessionDocumentMetadata, opener: HTMLButtonElement): void {
  const target = router.resolve({ name: 'session-document', params: { id: sessionId.value, documentId: document.documentId, versionId: document.versionId } })
  window.open(target.href, '_blank', 'noopener,noreferrer')
}
function closeSessionDocument(): void {
  sessionDocumentState.close()
  sessionDocumentOpener.value = null
}
async function downloadSessionDocument(document: SessionDocumentMetadata): Promise<void> {
  try {
    const blob = await fetchSessionDocumentDownload(sessionId.value, document)
    const url = URL.createObjectURL(blob)
    const anchor = window.document.createElement('a')
    anchor.href = url
    anchor.download = document.format === 'html'
      ? `${document.displayName.replace(/\.html?$/i, '')}.static.html`
      : document.displayName
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  } catch {
    // Keep the already verified preview readable if a download request fails.
  }
}
const { acceptAgentPlan, planForSession, todoForSession } = useAgentPlanProgress()
const zcodeTodo = todoForSession(sessionId)
const currentPlan = planForSession(sessionId)
const planPanelOpen = ref(localStorage.getItem('pocketctl_plan_panel_open') === 'true')
const sessionFullscreen = ref(false)
const toolbarOverflowOpen = ref(false)
const toolbarOverflowEl = ref<HTMLElement | null>(null)
const codexQuota = ref<InstanceType<typeof CodexQuota>|null>(null)
const zcodeQuota = ref<InstanceType<typeof ZcodeQuota>|null>(null)
function openCodexQuota(){
 toolbarOverflowOpen.value=false
 nextTick(()=>{toolbarOverflowEl.value?.querySelector<HTMLButtonElement>('.toolbar-more-btn')?.focus();codexQuota.value?.show()})
}
function openZcodeQuota(){
 toolbarOverflowOpen.value=false
 nextTick(()=>{toolbarOverflowEl.value?.querySelector<HTMLButtonElement>('.toolbar-more-btn')?.focus();zcodeQuota.value?.show()})
}
const agentFilterOpen = ref(false)
const agentFilterEl = ref<HTMLElement | null>(null)
const hostFilterOpen = ref(false)
const hostFilterEl = ref<HTMLElement | null>(null)
const hostFilterTrigger = ref<HTMLButtonElement | null>(null)
const hostFilterSearch = ref<HTMLInputElement | null>(null)
const hostSearch = ref('')
const selectedAgentType = ref('all')
const planCompleted = computed(() => currentPlan.value ? completedPlanItemCount(currentPlan.value) : 0)
const planButtonLabel = computed(() => currentPlan.value
  ? t('plan.open', { completed: planCompleted.value, total: currentPlan.value.items.length })
  : '')
function setPlanPanelOpen(open: boolean) {
  planPanelOpen.value = open
  localStorage.setItem('pocketctl_plan_panel_open', String(open))
  if (open) fileChangePanelOpen.value = false
}
function togglePlanPanel() { setPlanPanelOpen(!planPanelOpen.value) }
function togglePlanFromOverflow() {
  if (isMobile.value) {
    setFileChangePanelOpen(false)
    window.dispatchEvent(new CustomEvent('pocketctl:open-mobile-session-plan'))
  } else {
    togglePlanPanel()
  }
  toolbarOverflowOpen.value = false
}
function closePlanPanel() { setPlanPanelOpen(false) }
const fileChangePanelOpen = ref(false)
const fileChangeMessages = computed(() => messages.value.filter((message: any) => message.type === 'agent_file_change'))
const fileChangeSummary = computed(() => summarizeFileChanges(fileChangeMessages.value))
const fileChangeFileCount = computed(() => fileChangeSummary.value?.fileChange.files.length ?? 0)
const fileChangeAdditions = computed(() => fileChangeSummary.value?.fileChange.additions ?? 0)
const fileChangeDeletions = computed(() => fileChangeSummary.value?.fileChange.deletions ?? 0)
const fileChangeButtonLabel = computed(() => t('session.file_change_edited_files', { n: fileChangeFileCount.value }))
function setFileChangePanelOpen(open: boolean) {
  fileChangePanelOpen.value = open
  if (open) setPlanPanelOpen(false)
}
function toggleFileChangePanel() { setFileChangePanelOpen(!fileChangePanelOpen.value) }
function toggleFileChangeFromOverflow() {
  toggleFileChangePanel()
  toolbarOverflowOpen.value = false
}
function closeFileChangePanel() { setFileChangePanelOpen(false) }
function onFileChangePanelKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && (hostFilterOpen.value || fileChangePanelOpen.value || toolbarOverflowOpen.value || agentFilterOpen.value)) event.preventDefault()
  if (event.key === 'Escape' && hostFilterOpen.value) {
    hostFilterOpen.value = false
    hostFilterTrigger.value?.focus()
  }
  if (event.key === 'Escape' && fileChangePanelOpen.value) closeFileChangePanel()
  if (event.key === 'Escape' && toolbarOverflowOpen.value) toolbarOverflowOpen.value = false
  if (event.key === 'Escape' && agentFilterOpen.value) agentFilterOpen.value = false
}
const mobileFileChange = ref<AgentFileChangeMessage | null>(null)
const fileChangeOpener = ref<HTMLElement | null>(null)
function openFileChangeSheet(message: AgentFileChangeMessage, opener: HTMLElement) {
  mobileFileChange.value = message
  fileChangeOpener.value = opener
}
function closeFileChangeSheet() {
  mobileFileChange.value = null
}
const messages = ref<any[]>([])
const openCodeStructuredTypes = new Set<OpenCodeStructuredType>(['agent_file', 'agent_patch', 'agent_todo', 'agent_subtask', 'agent_profile'])
function isOpenCodeStructuredType(type: string): type is OpenCodeStructuredType {
  return openCodeStructuredTypes.has(type as OpenCodeStructuredType)
}
// Every named live consumer below is excluded from the generic subscription,
// so a websocket broadcast can never render it twice. Keep this complete even
// for non-rendering session handlers: unknown future event types need not carry
// classification metadata to get a visible fallback row.
const explicitlyRoutedLiveEventTypes = new Set<string>([
  ...knownNonTimelineControlEventTypes,
  'connection_restored', 'session_list', 'session_created', 'daemon_list',
  'daemon_status', 'computer_use_report', 'session_create_failed', 'session_adoption_result', 'invocation_result', 'command_list', 'session_agent_list', 'session_agent_changed',
  'session_meta', 'session_model_changed', 'replay_batch', 'replay_end',
  'user_message_ack', 'user_message_nack', 'user_message_receipt', 'session_interrupt_receipt',
  'user_text', 'agent_text', 'agent_plan', 'agent_reasoning', 'agent_retry',
  'agent_compaction', 'agent_file_change', ...openCodeStructuredTypes,
  'tool_call', 'tool_result', 'approval_request', 'approval_resolved',
  'question_request', 'question_resolved', 'mcp_elicitation_request',
  'mcp_elicitation_resolved', 'interactive_prompt', 'turn_status', 'error',
  'command_receipt', 'interaction_result', 'interactive_resolved', 'subagent_discovered',
  'subagent_title_update', 'subagent_usage', 'permission_config_changed',
  'session_status', 'session_title_update', 'session_deleted', 'session_access_revoked', 'session_pinned',
  'session_id_changed', 'session_documents_changed', 'session_files_changed',
])
const listSelection = takeComposerSelection(user.value?.id, sessionId.value)
const deniedSessions = ref(new Set<string>())
const deletedSessions = new Set<string>()
let metaRequestId = ''
const lastExecution=ref<ExecutionIdentity>()
const originalExecution=ref<ExecutionIdentity>()
const executionEvidence=ref<MetaEvidence>()
const checkFailed=ref(false)
let metaScope='',metaGeneration=-1
let verifyingAccess: number | undefined
const accessDenied = computed(() => deniedSessions.value.has(sessionId.value))
const pendingControl = ref(new Map<string, Record<string, unknown>>())
function mergePendingControl(row: any) {
  const patch = pendingControl.value.get(row.session_id)
  pendingControl.value.delete(row.session_id)
  if (!patch || sessionComposerAccess(row) === 'readonly') return row
  return { ...row, ...patch }
}
// Catch-up events can arrive as standalone WebSocket frames as well as in a
// replay batch. Only live discovery and metadata update current routing facts.
function applyLiveControlFields(msg: any): boolean {
  if (!msg.session_id || msg.resync === true || msg.payload?.resync === true
    || deniedSessions.value.has(msg.session_id) || cachePrivacyBlocked.value) return false
  const patch: Record<string, unknown> = {}
  for (const key of ['agent_type', 'source', 'control_mode', 'is_subagent']) {
    if (msg[key] !== undefined) patch[key] = msg[key]
  }
  if (!patch.agent_type && typeof msg.agent === 'string') patch.agent_type = msg.agent
  if (Array.isArray(msg.capabilities)) patch.capabilities = msg.capabilities
  if (Object.keys(patch).length) {
    const row = allSessions.value.find(row => row.session_id === msg.session_id)
    if (row) Object.assign(row, patch)
    else if (msg.session_id === sessionId.value) pendingControl.value.set(msg.session_id, { ...pendingControl.value.get(msg.session_id), ...patch })
  }
  return true
}
const sidebarSnapshotFresh = ref(false)
const freshSessionIds = ref(new Set<string>())
const freshHostIds = ref(new Set<string>())
let controlGeneration = 0
function invalidateConnectionFacts() {
  sidebarSnapshotFresh.value = false
  bindingGeneration++
  pendingControl.value.clear()
  confirmedBinding.value = ''
  controlGeneration++
  executionEvidence.value=undefined
  metaRequestId=''
  freshSessionIds.value = new Set()
  freshHostIds.value = new Set()
}
watch(connected, online => {
  if (!online) {
    originalExecution.value=originalAtDisconnect(lastExecution.value,logicalTurn.value)
    stopUnknown()
    invalidateConnectionFacts()
    cancelReceiptLookup()
    interruptCatalogRequest()
  }
}, { flush: 'sync' })
const allSessions = ref<any[]>([])
const cachePrivacyBlocked = ref(false)
const cachedSessions = ref<any[]>([])
const cachedHosts = ref<Record<string, any>>({})
const cachedOrganization = ref<any>(null)
const cachedHistory = ref<any[]>([])
const navigationFresh = ref(false)
const navigationFailed = ref(false)
const historyCacheReady = ref(false)
let historyCacheRequest = 0
let historyPreviewRead: Promise<void> | undefined
let cachedReadingAnchor: ReadingAnchor | undefined
let historyLoadStart: number | undefined
let sidebarNavigation: { id: string; start: number } | undefined
// Anonymous counters for local DevTools. Never include conversation IDs or text.
const switchStats = { hot: 0, warm: 0, evicted: 0, reset: 0, superseded: 0, revoked: 0 }
let previewSource: 'memory' | 'disk' = 'disk'
let navigationRequest = 0
let historyCacheTimer: ReturnType<typeof setTimeout> | undefined
const listedSessions = computed(() => navigationFresh.value ? allSessions.value : cachedSessions.value.length ? cachedSessions.value : allSessions.value)
// Only the mounted personal browser keeps these display-only snapshots. Use the
// same grant and invalidation ticket as the encrypted disk preview.
type PreviewTicket = ReturnType<typeof personalReadCache.ticket>
type ReadingAnchor = { id: string; top: number }
type HistoryPreview = { version: 2; codexInputsPaired?: boolean; rows: any[]; anchor?: ReadingAnchor; groups: Record<string, boolean> }
// Reducer state never leaves this mounted, authenticated personal workspace.
// The display projection is separate: no approval or write state is restored from it.
interface RetainedTimeline {
  rows: any[]
  streams: ContentStreamAssembler
  pendingTools: typeof pendingToolResults
  files: ReturnType<typeof createAgentFileChangeReducer>
}
type LiveText = { event: Record<string, any>; bytes: number }
type RecentView = HistoryPreview & { ticket: PreviewTicket; bytes: number; history?: WarmHistory; timeline?: RetainedTimeline; text?: LiveText[] }
// Standalone chunks can precede durable replay. Keep only display data scoped
// to the active personal ticket, never controls, grants, local sends or usage.
const liveText = new Map<string, LiveText>()
let liveTextBytes = 0
const textEncoder = new TextEncoder()
const liveTextFields = ['stream_id', 'chunk_seq', 'byte_offset', 'final', 'total_bytes', 'streaming',
  'event_id', 'previous_event_id', 'message_id', 'part_id', 'revision', 'replace', 'snapshot',
  'turn_id', 'source_turn_id', 'actor_scope', 'flow_scope', 'content_class', 'seq']
function textIdentity(event: any) {
  const stream = event.stream_id ?? event.payload?.stream_id
  const seq = event.chunk_seq ?? event.payload?.chunk_seq
  if (stream && Number.isInteger(seq)) return JSON.stringify([event.type, stream, seq])
  const part = event.part_id ?? event.payload?.part_id
  const revision = event.revision ?? event.payload?.revision
  if (part && revision) return JSON.stringify([event.type, 'part', part, revision])
  return overlapKey(event)
}
function clearLiveText() { liveText.clear(); liveTextBytes = 0 }
function forgetLiveText(event: any) {
  if (!liveText.size || event.agent_id || event.payload?.agent_id) return
  const key = textIdentity(event)
  const old = key && liveText.get(key)
  if (key && old) { liveTextBytes -= old.bytes; liveText.delete(key) }
}
function rememberLiveText(evt: any, type: string) {
  if (!previewOwner || !warmPages || previewOwner.session !== sessionId.value ||
      evt.agent_id || evt.payload?.agent_id || (evt.session_id && evt.session_id !== sessionId.value)) return
  const text = evt.text ?? evt.content ?? evt.payload?.text ?? evt.payload?.content ?? ''
  if (typeof text !== 'string') return
  const event: Record<string, any> = { type, session_id: sessionId.value, text }
  for (const field of liveTextFields) {
    const value = evt[field] ?? evt.payload?.[field]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') event[field] = value
  }
  if (!event.stream_id && !event.part_id && !event.streaming && !event.event_id && !event.seq) return
  const key = textIdentity(event) ?? 'legacy:' + ++legacyTextSequence
  if (liveText.has(key)) return
  const bytes = textEncoder.encode(JSON.stringify(event)).length
  if (bytes > 768 * 1024) return
  liveText.set(key, { event, bytes })
  liveTextBytes += bytes
  while (liveTextBytes > 768 * 1024 || liveText.size > 2048) {
    const first = liveText.keys().next().value!
    liveTextBytes -= liveText.get(first)!.bytes
    liveText.delete(first)
  }
}
let legacyTextSequence = 0
let timelineDirty = false
const retainedRowTypes = new Set(['user_text', 'agent_text', 'agent_reasoning', 'tool_call', 'turn_status', 'agent_retry', 'agent_file_change'])
function retainTimeline(history: WarmHistory | undefined): RetainedTimeline | undefined {
  if (!history || timelineDirty || history.pages[0].proof.first !== loadedMinId.value ||
      messages.value.length > 1600 || Object.keys(subagentMessages.value).length ||
      messages.value.some(row => !retainedRowTypes.has(row.type) || row.__msg_id || row.request_id || row.computerUse)) return
  return { rows: messages.value, streams: contentStreams, pendingTools: pendingToolResults, files: fileChangeReducer }
}
let warmPages: HistoryPage[] | undefined
let pageCapture: HistoryPageCapture | undefined
let latestCapture: HistoryPageCapture | undefined
let pendingResume: { timeline?: RetainedTimeline; text?: LiveText[]; history: WarmHistory; ticket: PreviewTicket; accepted: boolean; live: any[]; overlap: Set<string> } | undefined
const recentViews = new Map<string, RecentView>()
const openToolGroups = ref<Record<string, boolean>>(Object.create(null))
let previewOwner: { session: string; ticket: PreviewTicket } | undefined
// A deep link opens an isolated around-window. Its underlying timeline
// is not a new reading position until the user navigates in that timeline.
let evidenceEntry = !!(route.query.request_id || route.query.event_id)
function captureHistoryPreview(session: string, includeStreaming = false): HistoryPreview | undefined {
  if (accessDenied.value || cachedHistory.value.length || !historyCacheReady.value || cachePrivacyBlocked.value
    || !allSessions.value.some(row => row.session_id === session && !row.team_id && !row.share_id && !row.shared)) return
  const anchor = autoScroll.value || evidenceEntry ? undefined : historyReadingAnchor()
  const index = anchor ? messages.value.findIndex(row => row.id === anchor.id) : -1
  const nearby = index >= 0
    ? messages.value.slice(Math.max(0, index - 18), index + 36)
    : messages.value
  const rows = historyPreview(nearby, { includeStreaming })
  if (!rows.length) return
  if (anchor && rows.some(row => row.id === 'cache-tools-' + anchor.id)) anchor.id = 'cache-tools-' + anchor.id
  const groups = Object.fromEntries(rows.filter(row => row.call_id && Object.prototype.hasOwnProperty.call(openToolGroups.value, row.call_id))
    .map(row => [row.call_id, openToolGroups.value[row.call_id]]))
  return { version: 2, codexInputsPaired: true, rows, anchor: rows.some(row => row.id === anchor?.id) ? anchor : undefined, groups }
}

const historyCacheName = (session = sessionId.value) => 'history:' + JSON.stringify([session, ''])
function rememberRecentView() {
  if (!previewOwner) return
  const { session } = previewOwner
  const ticket = previewOwner.ticket
  if (!personalReadCache.canShowMemoryPreview(ticket)) return
  const snapshot = captureHistoryPreview(session, true)
  if (!snapshot) return
  recentViews.delete(session)
  const history = warmPages?.length && warmPages.at(-1)!.proof.last === latestCursor.value
    && !isLoading.value && !isLoadingBackward.value && !pendingResume
    ? { pages: warmPages, hasMore: hasMore.value || warmPages[0].proof.first !== loadedMinId.value } : undefined
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length + (history?.pages.reduce((n, p) => n + p.bytes, 0) ?? 0)
  const text = history && liveText.size ? [...liveText.values()] : undefined
  recentViews.set(session, { ...snapshot, ticket, bytes: bytes + (text ? liveTextBytes : 0), history, text, timeline: retainTimeline(history) })
  // Keep four live projections. Cooler entries retain only bounded replay pages and preview.
  let retained = 0
  for (const entry of [...recentViews.values()].reverse()) {
    if (entry.timeline && ++retained > 4) entry.timeline = undefined
  }
  let used = [...recentViews.values()].reduce((n, entry) => n + entry.bytes, 0)
  for (const [id, entry] of recentViews) {
    if (recentViews.size <= 20 && used <= 8 * 1024 * 1024) break
    if (id === sessionId.value && id !== session) continue
    recentViews.delete(id)
    switchStats.evicted++
    used -= entry.bytes
  }
  const stableRows = snapshot.rows.filter(row => !row.streaming)
  if (stableRows.length) {
    const anchor = stableRows.some(row => row.id === snapshot.anchor?.id) ? snapshot.anchor : undefined
    void personalReadCache.write(historyCacheName(session), { ...snapshot, rows: stableRows, anchor }, ticket)
  }
}

function saveHistoryPreview() {
  if (previewOwner?.session !== sessionId.value || returnTeamSessionID.value || returnTeamID.value
    || focusedSubAgentId.value || browseScope.value.type !== 'personal') return
  const snapshot = captureHistoryPreview(sessionId.value)
  if (snapshot) void personalReadCache.write(historyCacheName(), snapshot)
}
function scheduleHistoryPreview() {
  if (historyCacheTimer) clearTimeout(historyCacheTimer)
  historyCacheTimer = setTimeout(saveHistoryPreview, 500)
}
function hydrateHistoryPreview(allowPreview: boolean) {
  const request = ++historyCacheRequest, key = loadKey.value, ticket = personalReadCache.ticket(historyCacheName())
  cachedHistory.value = []; historyCacheReady.value = false
  historyPreviewRead = undefined
  cachedReadingAnchor = undefined
  previewOwner = undefined
  previewSource = 'disk'
  // Focused agents and Team/shared surfaces need their own offline policy.
  if (focusedSubAgentId.value || returnTeamSessionID.value || returnTeamID.value || browseScope.value.type !== 'personal') return
  previewOwner = { session: sessionId.value, ticket }
  const showPreview = (snapshot: HistoryPreview, plain = false) => {
    const rows = snapshot.codexInputsPaired ? snapshot.rows : restoreCodexPreviewRows(snapshot.rows, snapshot.anchor?.id)
    // Older previews may have omitted a tool or approval between two reasoning rows.
    cachedHistory.value = plain ? rows : rows.map(row => row.type === 'agent_reasoning' && row.previewReasoningRun == null
      ? { ...row, previewReasoningRun: String(row.id) } : row)
    cachedReadingAnchor = snapshot.anchor
    replyWindow.reveal(snapshot.anchor?.id)
    openToolGroups.value = Object.assign(Object.create(null), snapshot.groups)
    autoScroll.value = !snapshot.anchor
    nextTick(() => {
      if (request !== historyCacheRequest || key !== loadKey.value) return
      if (snapshot.anchor) restoreHistoryReadingAnchor(snapshot.anchor)
      else if (autoScroll.value) scrollToBottom()
    })
  }
  if (!allowPreview) return
  const recent = recentViews.get(sessionId.value)
  if (recent && personalReadCache.canShowMemoryPreview(recent.ticket)) {
    previewSource = 'memory'
    if (recent.timeline) switchStats.hot++
    else if (recent.history) switchStats.warm++
    if (recent.history) pendingResume = { timeline: recent.timeline, text: recent.text, history: recent.history, ticket: recent.ticket, accepted: false, live: [], overlap: new Set() }
    // Keep stable message keys across the preview hand-off. A plain text timeline
    // can be displayed as-is. Other content uses the allowlisted display projection.
    const plain = recent.timeline?.rows
    const textOnly = plain?.every(row => (row.type === 'user_text' || row.type === 'agent_text') && !row.deliveryStatus)
    showPreview(textOnly ? { ...recent, rows: plain! } : recent, !!textOnly)
    return recent.history
  }
  historyPreviewRead = personalReadCache.read<any[] | HistoryPreview>(historyCacheName(), ticket).then(snapshot => {
    if (!snapshot || !personalReadCache.valid(ticket) || key !== loadKey.value) return
    if (request !== historyCacheRequest || historyCacheReady.value) {
      // Replay can finish before IndexedDB decrypts. Restore a matching anchor
      // without replacing authoritative rows when this navigation still owns it.
      if (!Array.isArray(snapshot) && snapshot.version === 2 && snapshot.anchor && historyCacheReady.value
        && request + 1 === historyCacheRequest && autoScroll.value) {
        const row = replayMatch(snapshot.rows.find(row => row.id === snapshot.anchor?.id))
        if (row) {
          openToolGroups.value = Object.assign(Object.create(null), snapshot.groups)
          const anchor = { ...snapshot.anchor, id: String(row.id) }
          autoScroll.value = false
          replyWindow.reveal(anchor.id)
          nextTick(() => { if (key === loadKey.value) restoreHistoryReadingAnchor(anchor) })
        }
      }
      return
    }
    if (Array.isArray(snapshot)) {
      const legacy = snapshot.map(row => row.type === 'agent_reasoning' ? { ...row, previewReasoningRun: String(row.id) } : row)
      showPreview({ version: 2, rows: historyPreview(legacy), groups: {} })
    }
    else if (snapshot.version === 2 && Array.isArray(snapshot.rows)) showPreview(snapshot)
  }).finally(() => {
    if (key === loadKey.value && request === historyCacheRequest) historyPreviewRead = undefined
  })
}
function replayMatch(preview: any) {
  if (!preview) return
  const history = sourceMessages.value
  if (preview.type === 'cached_tool_group') {
    return history.find(row => row.type === 'tool_call' && row.call_id && row.call_id === preview.call_id)
  }
  if (preview.reading_event_id) {
    return history.find(row => row.reading_event_id === preview.reading_event_id && row.type === preview.type)
  }
  // Older previews may have no stable event identity. Skip ambiguous repeated text.
  const matches = history.filter(row => row.type === preview.type && row.role === preview.role
    && row.turn_id === preview.turn_id && String(row.content ?? '').slice(0, 16000) === preview.content)
  return matches.length === 1 ? matches[0] : undefined
}
function publishHistoryPreview() {
  const cacheAnchor = cachedReadingAnchor ?? (cachedHistory.value.length && !autoScroll.value ? historyReadingAnchor() : undefined)
  const cachedAnchorMessage = cachedHistory.value.find(row => String(row.id) === cacheAnchor?.id)
  const context = loadKey.value
  const cachedScrollTop = messagesEl.value?.scrollTop
  const match = cacheAnchor && replayMatch(cachedAnchorMessage)
  const anchorId = String(match?.id ?? cacheAnchor?.id ?? '')
  if (cacheAnchor) replyWindow.reveal(anchorId)
  cachedHistory.value = []; historyCacheReady.value = true; historyCacheRequest++
  if (cacheAnchor) {
    autoScroll.value = false
    nextTick(() => {
      if (context !== loadKey.value) return
      if (!restoreHistoryReadingAnchor({ ...cacheAnchor, id: anchorId })
        && messagesEl.value && cachedScrollTop !== undefined) messagesEl.value.scrollTop = cachedScrollTop
      cachedReadingAnchor = undefined
    })
  }
}
async function hydrateNavigationPreview() {
  const ticket = personalReadCache.ticket()
  const [sessions, hosts] = await Promise.all([personalReadCache.read<any[]>('sessions', ticket), personalReadCache.read<Record<string, any>>('hosts', ticket)])
  if (!personalReadCache.valid(ticket)) return
  if (!navigationFresh.value && sessions) cachedSessions.value = navigationSessions(sessions)
  if (hosts && !hostsFresh) cachedHosts.value = hosts
}

// P2: per-agent message buckets for sub-agent events (keyed by agentId)
const subagentMessages = ref<Record<string, any[]>>({})
// P1a: children token map keyed by agentId
const childrenToken = ref<Record<string, { tokenIn: number; tokenOut: number; tokenCache: number; tokenCacheCreate: number }>>({})
const invocationEnabled = ref(false)
const modelCommandListed = ref(false)
const modelCatalogFresh = ref(false)
const codexModelPicker = ref<InstanceType<typeof CodexModelPicker>>()
const skillMentionCatalog = ref<SkillMentionItem[] | null>(null)
const skillMentionCatalogConfirmed = ref(false)
const skillMentionComposing = ref(false)
const skillMentionSelection = ref<SkillMentionItem | null>(null)
const skillMentionError = ref('')
const skillMentionRefreshNeeded = ref(false)
const invocationFilter = ref('all')
const invocationError = ref('')
const catalogConnection = ref<'offline' | 'unconfirmed' | null>(null)
const catalogError = ref('')
const catalogRequestId = ref('')
const catalogHint = computed(() => {
  if (catalogConnection.value === 'offline') return t('session.catalog_disconnected')
  if (catalogConnection.value === 'unconfirmed') return t('session.catalog_check_unconfirmed')
  return catalogError.value
})
const catalogRefreshLabel = computed(() => t(catalogRequestId.value ? 'session.catalog_checking' : 'memory.git.refresh'))
let catalogTimer: ReturnType<typeof setTimeout> | undefined
let retriedCatalogOnRecovery = false
let recoveredDuringCatalogRequest = false
const invocationSelection = ref<CommandItem | null>(null)
const invocationDialog = ref<any>(null)
let invocationDraft = '', invocationName = '', invocationRequest = '', invocationCreateRequest = ''
let invocationRevision = -1, invocationConnection = -1, invocationSkipSave = false
function currentInvocation() {
  return editorRevision.value === invocationRevision && controlGeneration === invocationConnection
}
const nativeCommandMessages = new Map<string, {draft:string;revision:number;timer:ReturnType<typeof setTimeout>}>()
function finishNativeCommand(id: string, error = '') {
  const pending=nativeCommandMessages.get(id);if(!pending)return false
  clearTimeout(pending.timer);nativeCommandMessages.delete(id)
  if(error){invocationError.value=error;if(!messageInput.value.trim() && editorRevision.value===pending.revision+1)messageInput.value=pending.draft}
  return true
}
let invocationTimer: ReturnType<typeof setTimeout> | undefined
function finishCatalogRequest() {
  clearTimeout(catalogTimer)
  catalogRequestId.value = ''
  recoveredDuringCatalogRequest = false
}
function interruptCatalogRequest(state: 'offline' | 'unconfirmed' = 'unconfirmed') {
  if (catalogRequestId.value || skillMentionCatalog.value || modelCommandListed.value) catalogConnection.value = state
  modelCatalogFresh.value = false
  skillMentionCatalogConfirmed.value = false
  finishCatalogRequest()
  retriedCatalogOnRecovery = false
}
function requestInvocations() {
  if (stoppedAt.value || catalogRequestId.value || currentSessionAgent.value !== 'codex' || currentSession.value?.control_mode === 'legacy_read_only') return
  const id = crypto.randomUUID()
  if (!connected.value || !send({ type: 'list_invocations', session_id: sessionId.value, request_id: id })) {
    catalogConnection.value = 'unconfirmed'
    return
  }
  catalogRequestId.value = id
  // Relay expires invocation requests after 20s. Also release the button if its reply is lost.
  catalogTimer = setTimeout(() => {
    if (!recoveredDuringCatalogRequest || (skillMentionCatalog.value && !skillMentionCatalogConfirmed.value)
      || (modelCommandListed.value && !modelCatalogFresh.value)) {
      catalogConnection.value = 'unconfirmed'
    }
    finishCatalogRequest()
  }, 22_000)
}
function applyCatalogHostStatus(daemonId: string, online: boolean, previousOnline?: boolean) {
  if (!daemonId || daemonId !== currentHostId.value) return
  if (!online) {
    if (previousOnline !== false) interruptCatalogRequest('offline')
    return
  }
  if (!catalogConnection.value) return
  catalogConnection.value = null
  if (catalogRequestId.value) {
    recoveredDuringCatalogRequest = true
  } else if (!retriedCatalogOnRecovery) {
    retriedCatalogOnRecovery = true
    requestInvocations()
  }
}
function invokeDraft(text: string, id?: string, skipSave=false) {
  if (invocationRequest || !composerState.value.sendEnabled) return
  invocationRevision = editorRevision.value
  invocationConnection = controlGeneration
  invocationSkipSave = skipSave
  invocationDraft = text; invocationName = text.slice(1).split(/\s/)[0]; invocationError.value = ''
  invocationRequest = crypto.randomUUID()
  if (!send({type:'invoke_command',session_id:sessionId.value,request_id:invocationRequest,content:text,invocation_id:id})) { invocationRequest='';invocationError.value='连接不可用，草稿已保留';return }
  invocationTimer = setTimeout(() => { invocationRequest='';invocationError.value='调用超时，请确认状态后重试' },22000)
}
function chooseInvocation(args: string) { invocationDialog.value=null;if(!currentInvocation())return;messageInput.value='/'+invocationName+(args?' '+args:'');invokeDraft(messageInput.value, invocationSelection.value?.id) }
function handleInvocationResult(msg: any) {
  if (msg.session_id!==sessionId.value) return
  if (codexModelPicker.value?.receive?.(msg)) return
  if (catalogRequestId.value && msg.request_id === catalogRequestId.value) {
    const recovered = recoveredDuringCatalogRequest
    finishCatalogRequest()
    catalogError.value = ''
    if (msg.code === 'daemon_unreachable' || msg.code === 'invocation_timeout' || msg.code === 'session_control_unavailable') {
      modelCatalogFresh.value = false
      skillMentionCatalogConfirmed.value = false
      if (!recovered || skillMentionCatalog.value || modelCommandListed.value) catalogConnection.value = msg.code === 'daemon_unreachable' ? 'offline' : 'unconfirmed'
      return
    }
    catalogConnection.value = null
    const unsupported = msg.code === 'invocations_unsupported'
    if (unsupported || (!msg.error && msg.invocation?.kind === 'catalog')) {
      retriedCatalogOnRecovery = false
      if (unsupported && invocationEnabled.value) {
        commandsCache.value = []
        invocationSelection.value = null
      }
      modelCommandListed.value = !unsupported && Array.isArray(msg.invocation.commands) && msg.invocation.commands.some((item: CommandItem) =>
        item.id === 'command:model' && item.name === 'model' && item.kind === 'command' && !item.unavailable)
      modelCatalogFresh.value = modelCommandListed.value
      invocationEnabled.value = !unsupported
      if (!unsupported) commandsCache.value = msg.invocation.commands || []
      skillMentionCatalog.value = !unsupported && msg.invocation.skill_mentions === true
        ? skillMentionItems(commandsCache.value) : null
      skillMentionCatalogConfirmed.value = !!skillMentionCatalog.value
      if (skillMentionRefreshNeeded.value && skillMentionCatalog.value) {
        skillMentionRefreshNeeded.value = false
        const selected = skillMentionSelection.value
        skillMentionError.value = skillMentionCatalog.value.some(item => item.id === selected?.id && !item.unavailable)
          ? '' : t('session.skill_mention_unavailable')
      }
      if (currentHostId.value && !confirmedHostOnline.value) setDaemonConnectivity(currentHostId.value, true)
    } else if (msg.error) {
      modelCatalogFresh.value = false
      catalogError.value = msg.error
    }
    return
  }
  if (!invocationRequest || msg.request_id!==invocationRequest) return
  clearTimeout(invocationTimer);invocationRequest=''
  if (msg.error) {
    if (msg.code !== 'invocations_unsupported') {
      invocationError.value = msg.code === 'daemon_unreachable' ? t('session.command_unreachable') : msg.error
    }
    return
  }
  if (!composerState.value.sendEnabled || controlGeneration !== invocationConnection) return
  const result=msg.invocation||{}
  if (!currentInvocation() && !(invocationName==='model' && result.kind==='text')) {
    invocationError.value=t('session.draft_changed')
    return
  }
  if (result.kind==='skill' || result.kind==='turn_command') {
    const revision = invocationRevision, connection = invocationConnection, draft = invocationDraft
    const request = createClientId()
    const dispatch = () => revision === editorRevision.value && controlGeneration === connection &&
      sendPromptText(draft,result.entry_id,undefined,undefined,request)
    if (personalDraftId.value && result.kind==='skill') {
      void freezeDraft({kind:'input',request},dispatch,invocationSkipSave)
    } else if (dispatch() && revision === editorRevision.value) {
      messageInput.value=''
    }
    invocationSelection.value=null
    return
  }
  if(result.kind==='skills'){invocationFilter.value='skill';commandsCache.value=result.commands||[];messageInput.value='/'+(result.query||'');popoverDismissed.value=false;invocationSelection.value=null;return}
  if(result.kind==='navigate'){router.push('/session/'+result.session_id);return}
  if(result.kind==='create'){
    const host=allSessions.value.find((s:any)=>s.session_id===sessionId.value)?.daemon_id
    if(!host){invocationError.value='当前主机不可用';return}
    invocationCreateRequest=crypto.randomUUID()
    send({type:'session_create',request_id:invocationCreateRequest,daemon_id:host,agent:'codex',cwd:result.cwd,force:result.force===true,prompt:'',model:currentModel.value,...(result.fork_from?{fork_from:result.fork_from}:{})});return
  }
  if(invocationName==='model' && result.kind==='text') {
    if(result.model) currentModel.value=result.model
    if(typeof result.effort==='string') currentEffort.value=result.effort
    invocationDialog.value=null
    if(currentInvocation()) messageInput.value=''
    invocationSelection.value=null
    return
  }
  invocationDialog.value=result
  if(!['choose','input'].includes(result.kind)&&currentInvocation()) {messageInput.value='';invocationSelection.value=null}
}
watch([sessionId, () => user.value?.id], () => {
  finishCatalogRequest()
  catalogConnection.value = null
  catalogError.value = ''
  retriedCatalogOnRecovery = false
  for (const pending of nativeCommandMessages.values()) clearTimeout(pending.timer)
  nativeCommandMessages.clear()
  invocationEnabled.value = false
  modelCommandListed.value = false
  modelCatalogFresh.value = false
  skillMentionCatalog.value = null
  skillMentionCatalogConfirmed.value = false
  skillMentionSelection.value = null
  skillMentionError.value = ''
  skillMentionRefreshNeeded.value = false
  resetSkillCaret()
  invocationFilter.value = 'all'
  invocationSelection.value = null
  invocationDialog.value = null
  invocationRequest = ''
  invocationError.value = ''
  clearTimeout(invocationTimer)
})
const draftOwner = computed(() => user.value?.id ? draftScope(getRelayOrigin() || location.origin, getRelayWs(), user.value.id, '', '') : '')
const memoryOwner = computed(() => JSON.stringify([draftOwner.value,
  allSessions.value.find(row=>row.session_id===sessionId.value)?.daemon_id || '']))
const { draft: messageInput, draftBase, clearDraft } = useScopedSessionDraft(sessionScope, sessionId, memoryOwner)
const commandsCache = ref<CommandItem[]>([])
const currentModel = ref('')            // resolved model name from session_meta event
const currentEffort = ref('')           // thinking-effort level from session_meta (low/medium/high/xhigh/max/ultracode)
const dshModels = ref<Array<{alias: string; name: string; supported_reasoning_efforts?: string[]; default_reasoning_effort?: string}>>([])
const dshSettingsPending = ref('')
const dshSettingsError = ref('')
const dshEfforts = computed(() => dshModels.value.find(m => m.alias === currentModel.value)?.supported_reasoning_efforts || [])
const dshSettingsDisabled = computed(() => isReadOnlyObserverSession.value || isDisconnected.value || isExecuting.value || !!dshSettingsPending.value || !dshModels.value.length)
const dshSettingsDisabledReason = computed(() => {
  if (isDisconnected.value) return t('session.dsh.offline')
  if (isReadOnlyObserverSession.value) return t('session.dsh.readOnly')
  if (isExecuting.value) return t('session.dsh.running')
  if (!dshModels.value.length) return t('session.dsh.noModels')
  return ''
})
function changeDSHModel(model: string, effort?: string) {
  if (dshSettingsDisabled.value || !dshModels.value.some(m => m.alias === model)) return
  const requestId = crypto.randomUUID()
  dshSettingsPending.value = requestId
  dshSettingsError.value = ''
  const selectedEffort = effort ?? dshModels.value.find(m => m.alias === model)?.default_reasoning_effort ?? ''
  if (!send({type: 'set_session_model', session_id: sessionId.value, request_id: requestId, model, effort: selectedEffort})) {
    dshSettingsPending.value = ''
    dshSettingsError.value = t('session.dsh.failed')
    return
  }
  setTimeout(() => {
    if (dshSettingsPending.value !== requestId) return
    dshSettingsPending.value = ''
    dshSettingsError.value = t('session.dsh.failed')
    requestSessionMeta()
  }, 16000)
}

const interactionCapabilities = computed<string[]>(() => currentSession.value?.capabilities || [])
const sessionAgents = ref<SessionAgentOption[]>([])
const currentOpenCodeAgent = ref('')
const sessionAgentsLoading = ref(false)
const sessionAgentError = ref('')
const sessionAgentSubmitting = ref(false)
const showHelpModal = ref(false)        // /help local command → full-screen modal
const replayReqId = ref(0)
const isLoading = ref(false)
const isSlowLoading = ref(false)
const HISTORY_SLOW_THRESHOLD_MS = 8_000
let historySlowTimer: ReturnType<typeof setTimeout> | null = null
// session-history-pagination: backward pagination state
const initialPageSize = computed(() => isMobile.value ? 20 : 12)
const pageSize = computed(() => isMobile.value ? 20 : 50)
const loadedMinId = ref(0)      // oldest loaded event id (backward cursor)
// Forward requests have a separate ID range and cursor so they can finish
// independently of an older-page read and its scroll anchor.
const latestCursor = ref<number>()
const latestRequest = ref<number | null>(null)
let latestSequence = 0
const latestEvents = new ReplaySessionTrustBuffer<any>()
let latestHadUpdates = false
const latestNotice = ref('')
let latestTimer: ReturnType<typeof setTimeout> | undefined
const liveOverlap = new Set<string>()
const replayOverlap = new Set<string>()

function overlapKey(event: any): string | undefined {
  const identity = event.seq ?? event.payload?.seq ?? event.event_id ?? event.payload?.event_id
  if (identity == null) return
  return JSON.stringify([event.session_id ?? sessionId.value, event.agent_id ?? '', event.type ?? event.event_type, identity])
}

function finishLatest(notice = '') {
  latestCapture = undefined
  clearTimeout(latestTimer)
  latestRequest.value = null
  latestEvents.reset()
  latestNotice.value = notice
  if (notice) latestTimer = setTimeout(() => { latestNotice.value = '' }, 2500)
}

function requestLatestPage() {
  latestCapture = warmPages && previewOwner ? new HistoryPageCapture() : undefined
  clearTimeout(latestTimer)
  latestRequest.value = --latestSequence
  latestNotice.value = 'session.refreshing_latest'
  latestTimer = setTimeout(() => finishLatest('session.history_read_failed'), 10000)
  const agent = focusedSubAgentId.value
  if (!send({
    type: agent ? 'replay_subagent' : 'replay', session_id: sessionId.value,
    ...(agent ? { agent_id: agent } : { web_history: true, lazy_tool_results: true }), direction: 'forward',
    last_seq: latestCursor.value, limit: pageSize.value, req_id: latestRequest.value,
  })) finishLatest('session.history_read_failed')
}

function refreshLatestMessages() {
  if (!connected.value || latestRequest.value !== null) return
  toolbarOverflowOpen.value = false
  if (latestCursor.value === undefined) {
    if (!isLoading.value) loadHistory()
    return
  }
  latestHadUpdates = false
  requestLatestPage()
}

function resetLatest() {
  finishLatest()
  latestCursor.value = undefined
  liveOverlap.clear()
  replayOverlap.clear()
}

watch(connected, online => {
  if (!online && latestRequest.value !== null) finishLatest('session.history_read_failed')
})

const isLoadingBackward = ref(false)  // a pagination (scroll-up) request in flight
const hasMore = ref(false)      // relay signaled older events exist
const historyViewportFill = new HistoryViewportFillCoordinator({ maxPages: 20, maxElapsedMs: 8000 })
let historyViewportResizeObserver: ResizeObserver | null = null
let historyViewportResizeTimer: ReturnType<typeof setTimeout> | null = null
let settledHistoryViewportHeight = 0
// One trust buffer spans every sequential replay page for this load. Pages do
// not overlap, so sharing it also carries explicit session-ID aliases from the
// newest page into older history without mixing event ordering.
const replayTrustEvents = new ReplaySessionTrustBuffer<any>()
const progressiveReplayEvents = replayTrustEvents
const olderReplayEvents = replayTrustEvents
function resetReplayTrustBuffers() {
  replayTrustEvents.reset()
}
let olderReplayScrollHeight = 0
let olderReplayScrollTop = 0
let olderReadingAnchor: { id: string; top: number } | undefined
const historyFeedback = ref('')
const historyReadFailed = ref(false)
// Supplement requests keep their own identity: automatic older pages may
// advance replayReqId before an initial snapshot arrives.
const taskSnapshotError = ref(false)
let taskSnapshotReqId = -1
let taskSnapshotTimer: ReturnType<typeof setTimeout> | undefined
function clearTaskSnapshotTimer() {
  if (taskSnapshotTimer) clearTimeout(taskSnapshotTimer)
  taskSnapshotTimer = undefined
}
function armTaskSnapshotDeadline() {
  clearTaskSnapshotTimer()
  taskSnapshotTimer = setTimeout(() => { taskSnapshotTimer = undefined; taskSnapshotError.value = true }, 2500)
}
function retryTaskSnapshot() {
  if (taskSnapshotTimer || focusedSubAgentId.value || taskSnapshotReqId < 0) return
  taskSnapshotError.value = false
  armTaskSnapshotDeadline()
  send({ type: 'replay_task_snapshot', session_id: sessionId.value, req_id: taskSnapshotReqId })
}
let historyPageTimer: ReturnType<typeof setTimeout> | undefined
let mobileHistoryNeedsGesture = false
const loadedHistoryIDs = new Set<string>()

function readingElement(row: HTMLElement) {
  return Array.from(row.children).find(child =>
    !child.matches('.recap,.read-divider') && !(child.classList.contains('turn-group-header') && !child.childElementCount) && child.getBoundingClientRect().height > 0)
}
function historyReadingAnchor(allowed?: Set<string>): { id: string; top: number } | undefined {
  const parent = messagesEl.value
  if (!parent) return
  const top = parent.getBoundingClientRect().top
  for (const row of parent.querySelectorAll<HTMLElement>('[data-history-message-id]')) {
    const id = row.dataset.historyMessageId!
    if (allowed && !allowed.has(id)) continue
    const element = readingElement(row)
    if (!element) continue
    const rect = element.getBoundingClientRect()
    if (rect.bottom > top) return { id, top: rect.top - top }
  }
}
function restoreHistoryReadingAnchor(anchor: typeof olderReadingAnchor, keepVisible = false): boolean {
  const parent = messagesEl.value
  if (!parent || !anchor) return false
  const id = String(reasoningGroups.value.continuationHeads.get(anchor.id)?.id ?? anchor.id)
  const row = Array.from(parent.querySelectorAll<HTMLElement>('[data-history-message-id]')).find(row => row.dataset.historyMessageId === id)
  const element = row && readingElement(row)
  if (!element) return false
  const rect = element.getBoundingClientRect()
  const top = keepVisible ? Math.max(anchor.top, Math.min(0, 24 - rect.height)) : anchor.top
  parent.scrollTop += rect.top - parent.getBoundingClientRect().top - top
  return true
}

let historyViewportWidth = 0
let fullscreenReadingPosition: { context: string; anchor: ReturnType<typeof historyReadingAnchor> } | undefined
function rememberFullscreenReadingPosition() {
  fullscreenReadingPosition = sessionFullscreen.value && !autoScroll.value
    ? { context: loadKey.value, anchor: historyReadingAnchor() }
    : undefined
}
async function toggleMobileToolCalls() {
  mobileShowToolCalls.value = !mobileShowToolCalls.value
  saveMobileToolVisibility(mobileShowToolCalls.value)
}
watch(sessionFullscreen, async () => {
  const anchor = historyReadingAnchor(), context = loadKey.value, following = autoScroll.value
  await nextTick()
  if (context !== loadKey.value) return
  historyViewportWidth = messagesEl.value?.clientWidth ?? 0
  if (following) scrollToBottom()
  else restoreHistoryReadingAnchor(anchor)
  rememberFullscreenReadingPosition()
}, { flush: 'pre' })
watch(showToolCalls, async (value) => {
  const parent = messagesEl.value
  const context = loadKey.value
  const atBottom = parent ? parent.scrollHeight - parent.scrollTop - parent.clientHeight < 60 : true
  const anchor = historyReadingAnchor(new Set(sourceMessages.value.filter(message => showsMobileMessage(message, value)).map(message => String(message.id))))
  // Keep the same operation budget and cursor; its visible total is recomputed at replay_end.
  mobileHistoryNeedsGesture = true
  await nextTick()
  if (context !== loadKey.value) return
  if (atBottom) scrollToBottom()
  else restoreHistoryReadingAnchor(anchor)
  if (isLoadingBackward.value) olderReadingAnchor = historyReadingAnchor()
}, { flush: 'pre' })
function beginHistoryFill(input: Parameters<HistoryViewportFillCoordinator['begin']>[0]) {
  loadedHistoryIDs.clear()
  historyFeedback.value = ''
  historyReadFailed.value = false
  mobileHistoryNeedsGesture = false
  historyViewportFill.begin({ ...input, targetVisibleMessages: isMobile.value ? 20 : undefined })
}
function loadMoreMobileHistory() {
  if (!hasMore.value || isLoading.value || isLoadingBackward.value || historyViewportFill.mode || loadedMinId.value <= 0) return
  beginHistoryFill({ mode: 'older', baselineContentHeight: messagesEl.value?.scrollHeight ?? 0, requestedCursor: loadedMinId.value })
  requestOlderHistoryPage(loadedMinId.value)
}
// A read buffered by useWebSocket during ticket acquisition or 4029 backoff
// has not spent any of the server response budget. Admission flushes reads
// synchronously. Never re-send a page when starting that deadline.
let waitingForReplayAdmission: number | undefined
watch(connected, online => {
  if (!online || waitingForReplayAdmission === undefined) return
  const request = waitingForReplayAdmission
  waitingForReplayAdmission = undefined
  if (request === replayReqId.value && isLoading.value && !accessDenied.value && !cachePrivacyBlocked.value) {
    armHistoryPageTimeout()
  }
})
function startInitialReplay(frame: Record<string, unknown>) {
  const queued = send(frame)
  if (queued && !connected.value) waitingForReplayAdmission = replayReqId.value
  else armHistoryPageTimeout()
}
function armHistoryPageTimeout() {
  if (historyPageTimer) clearTimeout(historyPageTimer)
  const request = replayReqId.value
  historyPageTimer = setTimeout(() => {
    if (request !== replayReqId.value) return
    if (pendingResume) { pendingResume = undefined; warmPages = undefined; pageCapture = undefined }
    replayReqId.value++
    resetReplayTrustBuffers()
    historyReadFailed.value = historyViewportFill.mode === 'initial'
    finishHistoryViewportFill()
    historyFeedback.value = t('session.history_partial_failure')
  }, 10_000)
}

// PostgreSQL bigint values arrive from the Relay as JSON strings. Keep the
// component's pagination state numeric so cursor comparisons and the viewport
// fill coordinator behave the same in tests and against the live protocol.
function normalizeReplayCursor(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const cursor = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined
}

const resumeCopied = ref(false)  // session-resume-command: 复制恢复命令反馈
const showNewSession = ref(false)
const daemonList = computed(() => Object.values(daemons.value))
const currentSession = computed(() => allSessions.value.find((x: any) => x.session_id === sessionId.value))
const mobileHandoff = useMobileHandoff(id =>
  isMobile.value && connected.value && sessionId.value === id && !accessDenied.value &&
  !cachePrivacyBlocked.value && !deniedSessions.value.has(id) && !archivedView.value &&
  !focusedSubAgentId.value && !personalTeamBinding.value && !isReadOnlyObserverSession.value &&
  browseScope.value.type === 'personal' ? currentSession.value : undefined)
const { origin: mobileOrigin, title: handoffTitle } = mobileHandoff
function handoffFromDetail() {
  mobileHandoff.open(currentSession.value, () => { toolbarOverflowOpen.value = false },
    toolbarOverflowEl.value?.querySelector<HTMLButtonElement>('.toolbar-more-btn'))
}
const currentSessionAgent = computed(() => { const s: any = currentSession.value; return s?.agent_type || s?.agent || '' })
watch(currentSessionAgent, agent => { if(agent==='codex') requestInvocations() })
const currentSessionCapabilities = interactionCapabilities
const supportsMessageAcceptanceReceipt = computed(() =>
  currentSessionCapabilities.value.includes('message_acceptance_receipt'))
const isManagedOpenCode = computed(() => isManagedOpenCodeSession(
  currentSessionAgent.value,
  currentSession.value?.control_mode,
  currentSessionCapabilities.value,
))
const isLegacyOpenCodeSession = computed(() => currentSessionAgent.value === 'opencode' && !isManagedOpenCode.value)
// Observer sessions are read-only sync from their local stores. They
// can be viewed but never driven: no composer, no stop/approval/permission, no
// resume command (see buildResumeCommand). Used as a fail-closed gate for
// canWriteWhenConnected and the read-only banner.
const { quotaReached: reachedSyncLimit, concurrentSessions: syncUsage } = useQuota()
const stoppedAt = computed(() => currentSession.value?.sync_stopped_at)
const syncBlocked = ref(false)
watch(sessionId,()=>{syncBlocked.value=false})
watch(syncUsage,()=>{if (!reachedSyncLimit('concurrent_sessions')) syncBlocked.value=false})
const isReadOnlyObserverSession = computed(() => !!stoppedAt.value || isReadOnlyObserverAgent(currentSessionAgent.value)
  || currentSession.value?.source === 'observer')
const interactionCardsDisabled = computed(() => !bindingFresh.value || !!personalTeamBinding.value || !!focusedSubAgentId.value || !!accessDenied.value || !!currentSession.value?.archived_at || !!cachedHistory.value.length || cachePrivacyBlocked.value || isReadOnlyObserverSession.value || isDisconnected.value || (
  interactionConnectivity.value !== 'ready' || (
  currentSessionAgent.value === 'opencode'
  && !canControlOpenCodeInteractions(currentSessionAgent.value, currentSession.value?.control_mode, currentSessionCapabilities.value)
)))
const normalizedEffort = computed(() => normalizeEffort(currentEffort.value))
const effortVisible = computed(() => shouldShowEffort(currentSessionAgent.value || '', currentEffort.value))
const effortLabel = computed(() => {
  const known: Record<string, string> = {
    minimal: t('session.effort.minimal'), low: t('session.effort.low'), medium: t('session.effort.medium'),
    high: t('session.effort.high'), xhigh: t('session.effort.xhigh'), max: t('session.effort.max'), ultracode: 'Ultracode',
  }
  return known[normalizedEffort.value] || currentEffort.value.trim()
})
const isPendingSession = computed(() => sessionId.value.startsWith('pending-'))
const selectedIndex = ref(0)
const popoverDismissed = ref(false)
const status = ref('unknown')
const statusReady = ref(false)
const runtimeSnapshotReady = ref(false)
// A (web-post-send-feedback): transient flag set on sendMessage, cleared when
// the first running/busy/waiting status or agent_text arrives. Bridges the
// round-trip so the turn-bar shows "working" instantly instead of after daemon
// echoes session_status.
const awaitingStart = ref(false)
// L1: transient "send failed" banner (ws not open at send time).
const sendError = ref(false)
const sendFailureKey = ref('')
const interruptPendingDraft = ref('')
const interruptPendingHost = ref('')
// Relay forwarding is acknowledged per prompt. Managed Codex prompts carrying
// message_acceptance_receipt then wait for a second, app-server acceptance event.
type LocalSend = { session: string; message: any }
const localSends = new Map<string, LocalSend>()
const receiptScope = computed(() => {
  const host = currentSession.value?.daemon_id
  if (!user.value?.id || !host) return ''
  return draftScope(getRelayOrigin() || location.origin,getRelayWs(),user.value.id,host,'')
})
const lastChecked = ref<Record<string,string>>({})
const recoveredReceipts = ref<Record<string, SessionReceiptStatus | 'conflict'>>({})
let receiptRequest = 0
let receiptLookup: { key: string; controller: AbortController } | undefined

function cancelReceiptLookup() {
  receiptRequest++
  receiptLookup?.controller.abort()
  receiptLookup = undefined
}

function forgetStoredReceipt(id: string) {
  if (receiptScope.value && id) forgetReceipts(receiptScope.value, new Set([id]))
}

async function recoverSendReceipts() {
  const scope = receiptScope.value, session = sessionId.value
  if (!scope || !bindingFresh.value || accessDenied.value || personalTeamBinding.value || !freshSessionIds.value.has(session) || cachePrivacyBlocked.value || focusedSubAgentId.value || returnTeamID.value || returnTeamSessionID.value) return
  // Adopt the old host-less index only on the original same-origin WS path
  // after the authenticated list has provided this session's current host.
  const ws = new URL(getRelayWs())
  if (ws.pathname === '/ws' && ws.host === location.host && user.value?.id) {
    const legacy = JSON.stringify([getRelayOrigin() || location.origin, user.value.id])
    const moved = pendingReceiptIds(legacy,session).filter(id=>rememberReceipt(scope,session,id))
    if (moved.length) forgetReceipts(legacy,new Set(moved))
  }
  const ids = Array.from(new Set([...pendingReceiptIds(scope, session), ...pendingDrafts.value.filter(d => d.kind === 'input').map(d=>d.request)]))
  if (!ids.length) return
  // Show the unresolved submission even if talking to an older Relay.
  for (const id of ids) if (!localSends.has(id) && !recoveredReceipts.value[id]) recoveredReceipts.value[id] = 'unknown'
  if (!connected.value) return
  const key = JSON.stringify([scope, session, ids])
  if (receiptLookup?.key === key) return
  cancelReceiptLookup()
  const controller = new AbortController()
  receiptLookup = { key, controller }
  const request = receiptRequest
  const current = () => request === receiptRequest && scope === receiptScope.value && session === sessionId.value
    && !focusedSubAgentId.value && !cachePrivacyBlocked.value && !accessDenied.value
    && !personalTeamBinding.value && connected.value && bindingFresh.value && freshSessionIds.value.has(session)

  try {
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20)
      const result = await getSessionMessageReceipts(session, batch, controller.signal, true)
      if (!current()) return
      for (const id of batch) lastChecked.value[id] = new Date().toLocaleTimeString()
      for (const receipt of result.receipts || []) {
        if (!batch.includes(receipt.request_id)) continue
        applySendReceipt({ session_id:session, ...receipt },true)
      }
    }
  } catch (error:any) {
    if (current() && [403,404].includes(error?.status)) {
      // The endpoint may be absent on a legacy Relay. Only the authorized
      // summary check can establish that the session itself is gone.
      try { await readPersonalSessionSummary(session) }
      catch (summaryError:any) { if (current() && [403,404].includes(summaryError?.status)) denySessionAccess() }
    }
  }
  finally { if (receiptLookup?.controller === controller) receiptLookup = undefined }

}

watch([receiptScope, sessionId, bindingFresh, () => freshSessionIds.value.has(sessionId.value)], () => {
  cancelReceiptLookup()
  void recoverSendReceipts()
})
const recoveredReceiptCounts = computed(() => {
  const counts = { accepted: 0, rejected: 0, unknown: 0, conflict: 0 }
  for (const state of Object.values(recoveredReceipts.value)) counts[state]++
  return counts
})
const pendingAckTimers = new Map<string, ReturnType<typeof setTimeout>>()
const exitReason = ref('')
const currentPermission = ref<PermissionConfig>()
const pendingPermission = ref<PermissionConfig>()
const permissionMutable = ref(false)
const permissionMutableModes = ref<string[]>([])
const permissionError = ref('')
let permissionTimer: ReturnType<typeof setTimeout> | null = null
const showPermMenu = ref(false)
const runtimePermissionOptions = computed(() => permissionOptions(currentSessionAgent.value as AgentType, false, permissionMutableModes.value))
const currentPermissionValue = computed(() => currentPermission.value?.agent === 'claude-code' ? currentPermission.value.mode : currentPermission.value?.preset || '')
const currentPermLabel = computed(() => permissionTitleKey(currentPermission.value))
const permissionCanChange = computed(() => !isReadOnlyObserverSession.value && permissionMutable.value && !isExecuting.value && !isDisconnected.value && !pendingPermission.value)
const exitedAt = ref('')
const autoScroll = ref(true)
const hasUnreadReply = ref(false)
const unreadApprovalId = ref('')
const unreadApproval = computed(() => unreadApprovalId.value && renderMessages.value.find(row =>
  row.type === 'approval_request' && row.request_id === unreadApprovalId.value && row.status === 'pending'))
function visitNewContent() {
  continuity.cancelLanding()
  const request = unreadApproval.value
  unreadApprovalId.value = ''
  if (request && messagesEl.value) {
    if (scrollToRequest(messagesEl.value, request.request_id)) return
    const key = loadKey.value
    replyWindow.reveal(String(request.id))
    void nextTick(() => {
      if (messagesEl.value && key === loadKey.value) scrollToRequest(messagesEl.value, request.request_id)
    })
    return
  }
  scrollToBottom()
}
const { copiedId, copyId } = useSessionIdCopy(sessionId)
const copied = computed(() => copiedId.value === sessionId.value)
const messagesEl = ref<HTMLDivElement | null>(null)
const composerEl = ref<HTMLElement | null>(null)
const composerHeight = ref(0)
const composerFloatClearance = computed(() => Math.max(
  isMobile.value ? 112 : 156,
  composerHeight.value + 16,
))
const inputEl = ref<HTMLTextAreaElement | null>(null)
const permDropdownEl = ref<HTMLElement | null>(null)
const isInputFocused = ref(false)
// Textarea height (user-adjustable via drag handle, resets on page refresh)
const DEFAULT_TEXTAREA_HEIGHT = 72  // ~3 rows
const MIN_TEXTAREA_HEIGHT = 60
const MAX_TEXTAREA_HEIGHT = 400
const MOBILE_MIN_TEXTAREA_HEIGHT = 48
// Six 22px lines plus 13px vertical padding on each edge.
const MOBILE_MAX_TEXTAREA_HEIGHT = 158
const textareaHeight = ref(DEFAULT_TEXTAREA_HEIGHT)
const mobileTextareaHeight = ref(MOBILE_MIN_TEXTAREA_HEIGHT)
const composerTextareaHeight = computed(() => isMobile.value ? mobileTextareaHeight.value : textareaHeight.value)
const daemons = ref<Record<string, any>>({})

function setDaemonConnectivity(daemonId: string, online: boolean, update: any = {}) {
  if (!daemonId) return
  freshHostIds.value.add(daemonId)
  const previous = daemons.value[daemonId] || {}
  applyCatalogHostStatus(daemonId, online, previous.online)
  const restored = online && (previous.online === false || allSessions.value.some(row => row.daemon_id === daemonId && row.daemon_online === false))
  if (restored) {
    for (const session of allSessions.value) if (session.daemon_id === daemonId) freshSessionIds.value.delete(session.session_id)
    send({ type: 'list_sessions' })
    if (currentHostId.value === daemonId) requestSessionMeta()
  }
  daemons.value[daemonId] = {
    ...previous,
    daemon_id: daemonId,
    hostname: update.hostname || previous.hostname,
    alias: update.alias || previous.alias,
    online,
    ...(online ? {} : { last_seen_at: update.last_seen_at || previous.last_seen_at }),
  }
  for (const session of allSessions.value) {
    if (session.daemon_id === daemonId) session.daemon_online = online
  }
}
// Local host selection state (initialized from URL ?host= for backward compat)
let hostsFresh = false
const selectedHostId = ref((route.query.host as string) || '')
// Include connected hosts with no sessions as well as offline session hosts.
const uniqueHosts = computed(() => {
  const hosts = new Map<string, { daemon_id: string; name: string; online: boolean; count: number }>()
  for (const [id, d] of Object.entries({ ...cachedHosts.value, ...daemons.value })) {
    hosts.set(id, { daemon_id: id, name: d.daemon_alias || d.hostname || id.slice(0, 8), online: !!d.online, count: 0 })
  }
  for (const s of listedSessions.value) {
    if (!s.daemon_id) continue
    const existing = hosts.get(s.daemon_id)
    if (existing) {
      existing.count++
      if (!daemons.value[s.daemon_id]) existing.online ||= !!s.daemon_online
      continue
    }
    hosts.set(s.daemon_id, {
      daemon_id: s.daemon_id,
      name: s.daemon_alias || s.hostname || s.daemon_id.slice(0, 8),
      online: !!s.daemon_online,
      count: 1,
    })
  }
  return [...hosts.values()]
})
const selectedHostLabel = computed(() => selectedHostId.value
  ? uniqueHosts.value.find(host => host.daemon_id === selectedHostId.value)?.name || selectedHostId.value.slice(0, 8)
  : t('session.host_filter_all'))
const filteredHostOptions = computed(() => {
  const query = hostSearch.value.trim().toLocaleLowerCase()
  return [{ daemon_id: '', name: t('session.host_filter_all'), online: uniqueHosts.value.some(host => host.online), count: listedSessions.value.length }, ...uniqueHosts.value]
    .filter(host => !query || (host.daemon_id && `${host.name} ${host.daemon_id}`.toLocaleLowerCase().includes(query)))
})
const scopedHosts = computed(() => uniqueHosts.value.filter(host => !selectedHostId.value || host.daemon_id === selectedHostId.value))
const scopedHostCount = computed(() => scopedHosts.value.length)
const scopedOnlineHostCount = computed(() => scopedHosts.value.filter(host => host.online).length)
async function toggleHostFilter() {
  hostFilterOpen.value = !hostFilterOpen.value
  agentFilterOpen.value = false
  if (hostFilterOpen.value) {
    hostSearch.value = ''
    await nextTick()
    hostFilterSearch.value?.focus()
  }
}
function selectHostFilter(id: string) {
  selectedHostId.value = id
  hostFilterOpen.value = false
  hostFilterTrigger.value?.focus()
}
function sessionHostName(session: any): string {
  const d = daemons.value[session.daemon_id] || cachedHosts.value[session.daemon_id]
  return d?.daemon_alias || d?.hostname || session.daemon_alias || session.hostname || session.daemon_id?.slice(0, 8) || t('session.unknown_host')
}
const hostScopedSessions = computed(() => {
  const active = listedSessions.value.filter(isPersonalSidebarRow)
  if (!selectedHostId.value) return active
  return active.filter((s: any) => s.daemon_id === selectedHostId.value)
})
function normalizedAgentType(session: any): string {
  const raw = String(session?.agent_type || session?.agent || 'claude-code').toLowerCase()
  return raw === 'claude' ? 'claude-code' : raw
}
const agentFilterOptions = computed(() => {
  const counts = new Map<string, number>()
  for (const session of hostScopedSessions.value) {
    const agent = normalizedAgentType(session)
    counts.set(agent, (counts.get(agent) || 0) + 1)
  }
  const order = ['codex', 'codex-desktop', 'zcode-managed', 'zcode', 'opencode', 'claude-code']
  const agents = [...counts.keys()].sort((left, right) => {
    const leftIndex = order.indexOf(left)
    const rightIndex = order.indexOf(right)
    if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right)
    if (leftIndex === -1) return 1
    if (rightIndex === -1) return -1
    return leftIndex - rightIndex
  })
  return [
    { value: 'all', label: t('session.agent_filter_all'), count: hostScopedSessions.value.length },
    ...agents.map(value => ({ value, label: agentDisplayName(value), count: counts.get(value) || 0 })),
  ]
})
const activeAgentFilter = computed(() => agentFilterOptions.value.find(option => option.value === selectedAgentType.value) || agentFilterOptions.value[0])
const sessionSearch = ref(''), sessionSearchOpen = ref(false)
const sidebarScroller = ref<HTMLElement>()
const archivedView = ref(route.query.view === 'archived')
const findScope=ref(''),findError=ref(''),finding=ref(false),findRows=ref<any[]>([]),findNext=ref('')
const searching=computed(()=>!archivedView.value && !!(sessionSearch.value.trim() || findScope.value))
const watching=ref(false)
let findVersion=0,findDelay: ReturnType<typeof setTimeout>|undefined,previousY=0
function toggleSessionSearch(){
  sessionSearchOpen.value=!sessionSearchOpen.value
  if(!sessionSearchOpen.value){sessionSearch.value='';findScope.value=''}
}
async function setWatching(){
  const id=sessionId.value
  try {
    const r=await organizationRequest<{session_ids:string[]}>('/api/session-watch',{method:'POST',body:JSON.stringify({session_id:id,watched:!watching.value})})
    if(id===sessionId.value)watching.value=r.session_ids.includes(id)
    if(findScope.value==='watched')void findSessions()
  }catch{findError.value='continuity.failed'}
}
async function watchStatus(){
  const id=sessionId.value
  if(!connected.value||!sessionSearchOpen.value)return
  try{
    const r=await organizationRequest<{session_ids:string[]}>('/api/session-watch')
    if(id===sessionId.value)watching.value=r.session_ids.includes(id)
  }catch{watching.value=false}
}
watch([sessionSearchOpen,sessionId,connected],()=>{watching.value=false;void watchStatus()})
async function findSessions(cursor?:string){
  if(!searching.value || !connected.value || cachePrivacyBlocked.value || browseScope.value.type!=='personal')return
  const token=++findVersion
  finding.value=true;findError.value=''
  try{
    const page=await listOrganizedSessions({view:'active',q:sessionSearch.value.trim(),scope:findScope.value,agent:selectedAgentType.value==='all'?undefined:selectedAgentType.value,daemonId:selectedHostId.value||undefined,cursor,limit:40})
    if(token!==findVersion)return
    if(findScope.value && page.scope!==findScope.value){findError.value='continuity.old';return}
    findRows.value=[...new Map([...(cursor?findRows.value:[]),...page.sessions].map(row=>[row.session_id,row])).values()]
    findNext.value=page.next_cursor || ''
  }catch{if(token===findVersion)findError.value='continuity.failed'}
  finally{if(token===findVersion)finding.value=false}
}
watch(searching,(v)=>{
  if(v)previousY=sidebarScroller.value?.scrollTop||0
  else void nextTick(()=>{if(sidebarScroller.value)sidebarScroller.value.scrollTop=previousY})
},{flush:'sync'})
watch([sessionSearch,findScope,selectedHostId,selectedAgentType,connected,cachePrivacyBlocked,()=>archivedView.value,()=>user?.value?.id,()=>browseScope.value.type],()=>{
  clearTimeout(findDelay);findVersion++;findNext.value='';findError.value='';findRows.value=[]
  finding.value=searching.value && connected.value
  if(finding.value)findDelay=setTimeout(()=>void findSessions(),220)
},{flush:'sync'})
onBeforeUnmount(()=>{clearTimeout(findDelay);findVersion++})
function matchesSessionSearch(session: any): boolean {
  return !sessionSearch.value.trim() || `${session.title || ''} ${session.session_id || ''} ${session.cwd||''} ${session.hostname||''} ${session.daemon_id||''} ${session.project_name||''} ${session.model||''} ${session.agent_type||''}`.toLocaleLowerCase().includes(sessionSearch.value.trim().toLocaleLowerCase())
}
const visibleSessions = computed(() => hostScopedSessions.value.filter((session: any) =>
  (selectedAgentType.value === 'all' || normalizedAgentType(session) === selectedAgentType.value) && matchesSessionSearch(session)))
const projects = ref<SessionProject[]>([])
const projectOrderRevision = ref(0)
const ungroupedRevision = ref(0)
const archivedCount = ref(0)
const ungroupedCount = ref(0)

const archivedSessions = ref<any[]>([])
const isFileSession=computed(()=>['codex','codex-desktop'].includes(currentSessionAgent.value))
// Paint on every navigation. Only coalesce work for intermediate sidebar
// clicks, keeping the first click, retries and direct links immediate.
let lastSidebarClick = -Infinity
let deferredSession = ''
let deferredUntil = 0
let switchTimer: ReturnType<typeof setTimeout> | undefined
function switchDelay() {
  return deferredSession === sessionId.value ? Math.max(0, deferredUntil - performance.now()) : 0
}
function cancelSwitchRequest() {
  if (switchTimer !== undefined) { clearTimeout(switchTimer); switchStats.superseded++ }
  switchTimer = undefined
}
const sessionFiles=useCodexFiles(sessionId,computed(()=>isFileSession.value||!currentSessionAgent.value),
  computed(()=>isFileSession.value&&!returnTeamID.value&&!personalTeamBinding.value&&!cachePrivacyBlocked.value&&
    !accessDenied.value&&!archivedView.value&&!currentSession.value?.archived_at&&connected.value), switchDelay)
const selectedFile=sessionFiles.selected
const archivedCursor = ref<string | null>(null)
const sidebarBuckets = ref<Record<string, any[]>>({})
const sidebarCursors = ref<Record<string, string | null>>({})
const organizationLoaded = ref(false)
// A same-host refresh keeps the loaded rows until the replacement arrives.
const organizationPreview = computed(() => !organizationLoaded.value || navigationFailed.value ? cachedOrganization.value : null)
const showingCachedNavigation = computed(() => (!navigationFresh.value && cachedSessions.value.length > 0) || !!organizationPreview.value)
const sidebarPresenceLabel = computed(() => showingCachedNavigation.value
  ? t(navigationFailed.value ? 'session.cache_failed' : 'session.cache_updating')
  : t('session.host_filter_presence', { online: scopedOnlineHostCount.value, total: scopedHostCount.value }))
const sidebarPresenceDetail = computed(() => showingCachedNavigation.value
  ? t('session.cache_status_unknown') + ' · ' + sidebarPresenceLabel.value
  : sidebarPresenceLabel.value)
const projectMenuId = ref<string | null>(null)
const deletingProject = ref<SessionProject | null>(null)
const editingProject = ref<SessionProject | null>(null)
const newSessionProjectId = ref<string | null>(null)
const dragSessionId = ref<string | null>(null)
const dragProjectId = ref<string | null>(null)
const collapseKey = computed(() => `pocketctl-project-folds:${getRelayOrigin()}:${user?.value?.id || 'anonymous'}`)
const collapsedProjects = ref<Record<string, boolean>>({})
watch(collapseKey, key => { try { collapsedProjects.value = JSON.parse(localStorage.getItem(key) || '{}') } catch { collapsedProjects.value = {} } }, { immediate: true })
function toggleProject(id: string) {
  collapsedProjects.value[id] = !collapsedProjects.value[id]
  localStorage.setItem(collapseKey.value, JSON.stringify(collapsedProjects.value))
  if (!collapsedProjects.value[id] && !sidebarBuckets.value[id]) void loadSidebarBucket(id).catch(error => console.error('project bucket failed',error))
}
async function refreshProjects() {
  const request = ++navigationRequest, host = selectedHostId.value, ticket = personalReadCache.ticket()
  const cacheKey = 'organization:' + JSON.stringify([host, 'active'])
  cachedOrganization.value = null; navigationFailed.value = false
  let settled = false
  void personalReadCache.read<any>(cacheKey, ticket).then(snapshot => {
    if (!settled && request === navigationRequest && personalReadCache.valid(ticket) && snapshot) cachedOrganization.value = snapshot
  })
  try {
    const snapshot = await listProjects(host || undefined)
    const buckets: Record<string, OrganizedPage> = Object.fromEntries(await Promise.all(['ungrouped', ...snapshot.projects.filter(p => !collapsedProjects.value[p.id]).map(p => p.id)].map(async bucket => {
      const page = await listOrganizedSessions({ bucket, daemonId: host || undefined, limit: bucket === 'ungrouped' ? 30 : 5 })
      return [bucket, page] as const
    })))
    if (request !== navigationRequest || host !== selectedHostId.value || cachePrivacyBlocked.value) return
    settled = true; cachedOrganization.value = null
    projects.value = snapshot.projects
    archivedCount.value = snapshot.archived_count
    ungroupedCount.value = snapshot.ungrouped_count
    projectOrderRevision.value = snapshot.project_order_revision
    ungroupedRevision.value = snapshot.ungrouped_revision
    sidebarBuckets.value = Object.fromEntries(Object.entries(buckets).map(([id, page]) => [id, page.sessions]))
    sidebarCursors.value = Object.fromEntries(Object.entries(buckets).map(([id, page]) => [id, page.next_cursor]))
    organizationLoaded.value = true
    void personalReadCache.write(cacheKey, {
      projects: snapshot.projects.map(p => ({ id: p.id, name: p.name, count: p.count })),
      ungrouped_count: snapshot.ungrouped_count,
      buckets: Object.fromEntries(Object.entries(buckets).map(([id, page]) => [id, navigationSessions(page.sessions)])),
    }, ticket)
  } catch (error) {
    if (request !== navigationRequest) return
    navigationFailed.value = true
    if (cacheReadDenied(error)) { settled = true; cachedOrganization.value = null; cachedSessions.value = []; void personalReadCache.remove(cacheKey, ticket) }
  }
}
async function loadSidebarBucket(bucket: string, cursor?: string) {
  const request = navigationRequest, host = selectedHostId.value
  const page = await listOrganizedSessions({ bucket, daemonId: host || undefined, limit: bucket === 'ungrouped' ? 30 : 5, cursor })
  if (request !== navigationRequest || host !== selectedHostId.value || cachePrivacyBlocked.value) return
  sidebarBuckets.value[bucket] = cursor
    ? [...(sidebarBuckets.value[bucket] || []), ...page.sessions.filter(s => !(sidebarBuckets.value[bucket] || []).some(old => old.session_id === s.session_id))]
    : page.sessions
  sidebarCursors.value[bucket] = page.next_cursor
}

async function loadMoreSidebar(id: string) {
  if(id==='find')return findSessions(findNext.value)
  if (id === 'archived') return openArchived(archivedCursor.value || undefined)
  try { await loadSidebarBucket(id,sidebarCursors.value[id] || undefined) }
  catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.load_failed')) }
}
watch(selectedHostId, () => { projects.value = []; sidebarBuckets.value = {}; sidebarCursors.value = {}; organizationLoaded.value = false; void refreshProjects() })
function sortBucket(sessions: any[], mode: string) {
  return [...sessions].sort((a,b) => a.pinned !== b.pinned ? (a.pinned ? -1 : 1)
    : mode === 'manual' ? Number(a.manual_rank ?? 1e15) - Number(b.manual_rank ?? 1e15)
    : ((a.pinned && b.pinned ? new Date(b.pinned_at || 0).getTime() - new Date(a.pinned_at || 0).getTime() : 0)
      || Math.max(new Date(b.last_activity_at || 0).getTime(),new Date(b.membership_changed_at || 0).getTime(),new Date(b.created_at || 0).getTime())
        - Math.max(new Date(a.last_activity_at || 0).getTime(),new Date(a.membership_changed_at || 0).getTime(),new Date(a.created_at || 0).getTime())))
}
const sidebarRowsById = computed(() => {
  const members = new Map<string, any>(allSessions.value.filter(isPersonalSidebarRow).map(row => [row.session_id, row]))
  // Organization refreshes can deliver a newly discovered child before the next global snapshot.
  for (const bucket of Object.values(sidebarBuckets.value)) {
    for (const row of bucket) {
      const member = members.get(row.session_id)
      if (member && row.children?.length) {
        members.set(row.session_id, { ...member, children: row.children, subagent_count: row.children.length })
      }
    }
  }
  return members
})
function isPersonalSidebarRow(row: any) {
  return !!row.session_id && !row.archived_at && !row.is_subagent && !row.team_id && !row.share_id
    && !row.shared && !deniedSessions.value.has(row.session_id)
}
function matchesSidebarFilters(row: any) {
  return (!selectedHostId.value || row.daemon_id === selectedHostId.value)
    && (selectedAgentType.value === 'all' || normalizedAgentType(row) === selectedAgentType.value)
    && matchesSessionSearch(row)
}
function sidebarEntryKey(entry: any) {
  return entry.kind === 'session' ? `session-${entry.session_id}` : `${entry.kind}-${entry.id}`
}
function sidebarRowStatus(row: any) {
  const value = row.statusEffective || row.status
  const offline = !connected.value || row.daemon_online === false
  return row.__inProgress && offline && isInProgressStatus(value) ? 'disconnected' : value
}
const ordinarySidebarEntries = computed<any[]>(() => {
  if(searching.value){
    if(cachePrivacyBlocked.value || browseScope.value.type!=='personal')return []
    const local=!findScope.value && (!connected.value || !!findError.value || finding.value)
    const rows=local?visibleSessions.value:findRows.value
    return [...rows.filter(isPersonalSidebarRow).map((s:any)=>({...s,kind:'session',__cached:local})),...(findNext.value?[{kind:'loadMore',id:'find'}]:[])]
  }
  if (!archivedView.value && organizationPreview.value) {
    const snapshot = organizationPreview.value
    const rows = (id: string) => (snapshot.buckets?.[id] || [])
      .filter((s: any) => isPersonalSidebarRow(s) && matchesSidebarFilters(s)
        && (!navigationFresh.value || sidebarRowsById.value.has(s.session_id)))
      .map((s: any) => ({ ...s, kind: 'session', __cached: true }))
    return [{ kind: 'projectsLabel', id: 'projects' }, ...snapshot.projects.flatMap((p: any) => [{ ...p, kind: 'project', __cached: true }, ...(collapsedProjects.value[p.id] ? [] : rows(p.id))]), { kind: 'ungrouped', id: 'ungrouped', count: snapshot.ungrouped_count }, ...rows('ungrouped')]
  }
  if (archivedView.value) return [...archivedSessions.value.filter(s => !!s.archived_at && !deniedSessions.value.has(s.session_id) && matchesSessionSearch(s)).map(s => ({ ...s, kind: 'session' })),...(archivedCursor.value ? [{kind:'loadMore',id:'archived'}] : [])]
  const out: any[] = [{ kind: 'projectsLabel', id: 'projects' }]
  const enriched = (rows: any[]) => rows.flatMap(s => {
    const live = sidebarRowsById.value.get(s.session_id)
    if (!live && (navigationFresh.value || !isPersonalSidebarRow(s))) return []
    const row = { ...s, ...live, kind: 'session' }
    return matchesSidebarFilters(row) ? [row] : []
  })
  for (const project of projects.value) {
    const members = organizationLoaded.value ? (sidebarBuckets.value[project.id] || []) : sortBucket(visibleSessions.value.filter((s:any) => s.project_id === project.id),project.order_mode).slice(0,5)
    out.push({ ...project, kind: 'project' })
    if (!collapsedProjects.value[project.id]) out.push(...enriched(members))
    if (!collapsedProjects.value[project.id] && sidebarCursors.value[project.id]) out.push({kind:'loadMore',id:project.id})
  }
  const ungrouped = organizationLoaded.value ? (sidebarBuckets.value.ungrouped || []) : visibleSessions.value.filter((s:any) => !s.project_id)
  out.push({ kind: 'ungrouped', id: 'ungrouped', name: t('workspace.ungrouped'), count: organizationLoaded.value ? ungroupedCount.value : ungrouped.length })
  out.push(...enriched(ungrouped))
  if (sidebarCursors.value.ungrouped) out.push({kind:'loadMore',id:'ungrouped'})
  return out
})
const { entries: sidebarEntries, interaction, holdMenu, releaseInteraction } = useStableSessionEntries({
  scope: () => JSON.stringify([getRelayOrigin() || location.origin, user?.value?.id ?? null]),
  viewKey: () => JSON.stringify([
    selectedHostId.value, selectedAgentType.value, findScope.value, sessionSearch.value.trim().toLocaleLowerCase(),
    archivedView.value, browseScope.value.type, cachePrivacyBlocked.value,
  ]),
  enabled: () => browseScope.value.type === 'personal' && !cachePrivacyBlocked.value && !archivedView.value
    && (!showingCachedNavigation.value || navigationFresh.value),
  sessions: () => Array.from(sidebarRowsById.value.values()),
  entries: () => ordinarySidebarEntries.value,
  matches: matchesSidebarFilters,
  fresh: () => connected.value && sidebarSnapshotFresh.value,
})
function currentSidebarRow(id: string) {
  if (cachePrivacyBlocked.value || browseScope.value.type !== 'personal' || deniedSessions.value.has(id)) return
  if (!archivedView.value && !findRows.value.some(s=>s.session_id===id) && navigationFresh.value && !sidebarRowsById.value.has(id)) return
  return sidebarEntries.value.find(row => row.kind === 'session' && row.session_id === id && !row.__pendingDelete)
}
function canUseSidebarActions(id: string) {
  const row = currentSidebarRow(id)
  return !!row && !row.__cached
}
function openSidebarSession(row: any, agentId?: string) {
  const current = currentSidebarRow(row.session_id)
  if (!current || (agentId && !current.children?.some((child: any) => child.agentId === agentId))) return
  if (current.session_id !== sessionId.value) {
    const now = performance.now()
    // On a busy device, rendering the previous cold sidebar click can itself
    // take longer than the ordinary burst interval. Keep that burst together
    // while its empty history view is still awaiting the first response.
    const elapsed = now - lastSidebarClick
    const burst = elapsed < 230 || (elapsed < 500 && isLoading.value && !cachedHistory.value.length)
    deferredSession = !agentId && burst ? current.session_id : ''
    deferredUntil = now + 145
    lastSidebarClick = now
    sidebarNavigation = { id: current.session_id, start: now }
  }
  const path = `/session/${encodeURIComponent(current.session_id)}`
  if (agentId) void router.push({ path, query: { subagent: agentId } })
  else if (archivedView.value) void router.push({ path, query: { ...route.query, view: 'archived' } })
  else void router.push(path)
  releaseInteraction()
}
function finishSidebarRename(row: any) {
  if (!currentSidebarRow(row.session_id)) cancelRename()
  else void commitRename(row)
  releaseInteraction()
}
function confirmProjectDeletion(id: string) {
  projectMenuId.value = null
  const project = projects.value.find(item => item.id === id)
  if (project?.can_delete) deletingProject.value = project
}
function editProjectName(id: string) {
  projectMenuId.value = null
  const project = projects.value.find(item => item.id === id)
  if (!project) return
  editingProject.value = project
}
async function shiftProject(id: string, direction: number) {
  projectMenuId.value = null
  const ids = projects.value.map(p => p.id)
  const index = ids.indexOf(id); const next = index + direction
  if (next < 0 || next >= ids.length) return
  ;[ids[index], ids[next]] = [ids[next], ids[index]]
  try { await reorderProjects(ids, projectOrderRevision.value); await refreshProjects() }
  catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.reorder_failed')) }
}
async function dropOnProject(id: string | null) {
  if (dragProjectId.value && id && dragProjectId.value !== id) {
    const ids = projects.value.map(p => p.id)
    ids.splice(ids.indexOf(dragProjectId.value),1)
    ids.splice(ids.indexOf(id),0,dragProjectId.value)
    try { await reorderProjects(ids,projectOrderRevision.value) } catch (error) { window.alert(String(error)) }
    dragProjectId.value = null; await refreshProjects(); return
  }
  const sessionId = dragSessionId.value
  dragSessionId.value = null
  if (!sessionId || !currentSidebarRow(sessionId)) return
  try { await moveSession(sessionId,id); onMoved(sessionId,id) }
  catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.move_failed')) }
}
async function dropOnSession(target: any) {
  const movingId = dragSessionId.value; dragSessionId.value = null
  if (!movingId || target.__inProgress || movingId === target.session_id || !currentSidebarRow(target.session_id) || !currentSidebarRow(movingId)) return
  const moving = allSessions.value.find((s:any) => s.session_id === movingId)
  if (!moving) return
  if (moving.project_id !== target.project_id) {
    try { await moveSession(movingId,target.project_id || null); onMoved(movingId,target.project_id || null) }
    catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.move_failed')) }
    return
  }
  const project = projects.value.find(p => p.id === target.project_id)
  try {
    await reorderSession(target.project_id || 'ungrouped',movingId,target.session_id,Number(project?.revision ?? ungroupedRevision.value))
    await refreshProjects()
    send({ type: 'list_sessions' })
  } catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.reorder_failed')) }
}
function onMoved(id: string, projectId: string | null) {
  const s = allSessions.value.find((row:any) => row.session_id === id)
  if (s) s.project_id = projectId
  void refreshProjects()
}
function onArchived(id: string, archived: boolean) {
  if (archived) {
    const current = allSessions.value.find((s:any) => s.session_id === id)
    if (id === sessionId.value && current) current.archived_at = new Date().toISOString()
    else allSessions.value = allSessions.value.filter((s:any) => s.session_id !== id)
  }
  else archivedSessions.value = archivedSessions.value.filter((s:any) => s.session_id !== id)
  void refreshProjects()
  if (!archived) send({ type:'list_sessions' })
}
async function openArchived(cursor?: string) {
  archivedView.value = true
  try {
    const page = await listOrganizedSessions({ view:'archived', daemonId:selectedHostId.value || undefined, limit:100, cursor })
    archivedSessions.value = cursor ? [...archivedSessions.value,...page.sessions.filter(s => !archivedSessions.value.some(old => old.session_id === s.session_id))] : page.sessions
    archivedCursor.value = page.next_cursor
    if (sessionId.value === 'default') resolveDefaultSession()
  }
  catch (error) { window.alert(error instanceof Error ? error.message : t('workspace.archive_read_failed')) }
}
function leaveArchived() {
  archivedView.value = false
  if (route.query.view === 'archived') {
    const { view: _view, ...query } = route.query
    void router.replace({ path: route.path, query })
  }
}
watch(() => route.query.view, view => {
  if (view === 'archived') void openArchived()
  else archivedView.value = false
})
const currentSessionOutsideFilter = computed(() => !!currentSession.value && !visibleSessions.value.some(s => s.session_id === sessionId.value))
function showCurrentSessionInList() {
  browseScope.value={type:'personal'}
  selectedHostId.value = currentSession.value?.daemon_id || ''
  selectedAgentType.value = 'all'
  sessionSearch.value = ''
}
const runningSessionCount = computed(() => hostScopedSessions.value.filter((session: any) => ['running', 'busy', 'retry'].includes(session.statusEffective || session.status)).length)
function selectAgentFilter(agent: string) {
  selectedAgentType.value = agent
  agentFilterOpen.value = false
}

// subagent 折叠组：sidebar 会话列表展开/收起子代理
const folded = ref<Record<string, boolean>>({})
function toggleFold(id: string) { folded.value[id] = !folded.value[id] }

watch(agentFilterOptions, (options) => {
  if (!options.some(option => option.value === selectedAgentType.value)) selectedAgentType.value = 'all'
})

// When navigating directly to a session that belongs to a different host, follow it
watch(() => sessionId.value, (sid) => {
  if (!sid || sid.startsWith('pending-')) return
  const s = allSessions.value.find((s: any) => s.session_id === sid)
  if (selectedHostId.value && s?.daemon_id && s.daemon_id !== selectedHostId.value) {
    selectedHostId.value = s.daemon_id
  }
  if (s && selectedAgentType.value !== 'all' && normalizedAgentType(s) !== selectedAgentType.value) {
    selectedAgentType.value = 'all'
  }
})

const toolbarStatusLabel = computed(() => isLoadingBackward.value ? t('session.history_loading_more') : statusLabel.value)
const statusClass = computed(() => {
  if (isLoadingBackward.value) return 'running'
  const map: Record<string, string> = { running: 'running', busy: 'running', retry: 'running', waiting_approval: 'running', waiting_question: 'running', idle: 'running', completed: '', error: '', killed: '', disconnected: '', exited: '' }
  return map[status.value] || ''
})

const statusLabel = computed(() => {
  if (!runtimeSnapshotReady.value || !statusReady.value) return t('session.loading_history')
  return sessionStatusLabel(status.value)
})
function sessionStatusLabel(value: string) {
  const STATUS_KEYS: Record<string, string> = { running: 'session.status.running', busy: 'session.status.busy', retry: 'session.status.retry', waiting_approval: 'session.status.waiting_approval', waiting_question: 'session.status.waiting_question', waiting: 'session.status.waiting', idle: 'session.status.idle', completed: 'session.status.completed', error: 'session.status.error', killed: 'session.status.killed', disconnected: 'session.status.disconnected', exited: 'session.status.exited' }
  return t(STATUS_KEYS[value] || 'session.status.idle')
}

// Conversation connectivity must not follow the list filter.
const currentHostId = computed(() => currentSession.value?.daemon_id || '')
const isDaemonOnline = computed(() => {
  if (currentHostId.value) {
    const d = daemons.value[currentHostId.value]
    if (d?.online !== undefined) return d.online
    // Missing connectivity data is not an offline signal. Only an explicit
    // false may hide the composer; a later daemon snapshot/status event will
    // resolve the unknown state authoritatively.
    return currentSession.value?.daemon_online !== false
  }
  const s = allSessions.value.find((s: any) => s.session_id === sessionId.value)
  return s?.daemon_online ?? true
})

const isDisconnected = computed(() => {
  if (freshHostIds.value.has(currentHostId.value)) return daemons.value[currentHostId.value]?.online === false
  return freshSessionIds.value.has(sessionId.value) && currentSession.value?.daemon_online === false
})
const interactionConnectivity = computed<InteractionConnectivity>(() => {
  if (isDisconnected.value) return 'offline'
  if (!connected.value) return reconnecting.value ? 'connecting' : 'offline'
  if (isLoading.value || (currentSession.value && !freshSessionIds.value.has(sessionId.value))) return 'syncing'
  return 'ready'
})
function originalFence(turn?:string) {
  if(!managedCodex.value || !turn)return ''
  const stop=stopRecord.value
  const terminal=terminalByTurn.value.get(turn)
  if((stop?.pending && stop.target===turn) || terminal==='interrupted' || terminal==='abandoned' ||
    messages.value.some(row=>row.type==='turn_status' && !row.agent_id && row.actor_scope!=='subagent' &&
      row.turn_id===turn && row.turn_status==='interrupt_requested'))return 'stop'
  return terminal || (latestRootStart.value && latestRootStart.value.turn_id!==turn) ? 'verify':''
}
function blockedTurn(message:any):boolean {
  const fence=originalFence(message.turn_id)
  if(!fence)return false
  if(fence==='stop' || !message.reading_event_id || !message.request_id)return true
  const kind=message.type==='approval_request'?'approval':message.type==='question_request'?'question':undefined
  if(!kind)return true
  const host=currentHostId.value
  const result=useAttentionInbox().decision({sessionId:sessionId.value,kind,requestId:message.request_id,host,
    turn:message.turn_id,eventKey:message.reading_event_id})
  const proof=result.phase==='detail'?result:result.phase==='actions' && result.item?.daemon.id===host?result.item:undefined
  return !host || !proof?.request_verified || !proof.verified_for_turn ||
    proof.verified_for_turn!==latestRootStart.value?.turn_id || terminalByTurn.value.has(proof.verified_for_turn) ||
    proof.request_turn_id!==message.turn_id || proof.source_event_key!==message.reading_event_id
}
function interactionDisabledReason(message: any): string {
  if (blockedTurn(message)) return t(message.reason === 'user_requested' ? 'continuity.prior' : 'continuity.stale')
  const readiness = resolveInteractionReadiness({
    connectivity: interactionConnectivity.value,
    requestStatus: message.status,
    submitting: !!message.submitting,
    resultUnknown: !!message.resultUnknown,
    resolvedElsewhere: message.reason === 'resolved_elsewhere',
  })
  return readiness.reasonKey ? t(readiness.reasonKey) : ''
}
// Only a complete personal snapshot confirms an empty account. A host-specific
// response and the completion of the independent project request do not.
const waitingForSessions = computed(() => !navigationFresh.value && listedSessions.value.length === 0)
const sessionListSlow = ref(false)
const listAttempt = ref(0)
watch([waitingForSessions, listAttempt], ([waiting], _, cleanup) => {
  sessionListSlow.value = false
  if (!waiting) return
  const timer = setTimeout(() => { sessionListSlow.value = true }, 10_000)
  cleanup(() => clearTimeout(timer))
}, { immediate: true })
function retrySessionList() {
  listAttempt.value++
  send({ type: 'list_sessions' })
}

// True when there are zero sessions at all — the whole chat area should show
// a welcoming empty state instead of "unknown host" / error messages.
const hasNoSessions = computed(() => sessionId.value === 'default' && listedSessions.value.length === 0 && !cachedHistory.value.length)

// Empty state copy — adapts to whether a host is connected and sessions exist.
const chatEmptyTitle = computed(() => {
  if (waitingForSessions.value) return t('session.loading_list')
  if (!isDaemonOnline.value && allSessions.value.length === 0) return t('session.empty_no_host_title')
  if (allSessions.value.length === 0) return t('session.empty_no_session_title')
  return t('session.empty_select_title')
})
const chatEmptyDesc = computed(() => {
  if (waitingForSessions.value) return ''
  if (!isDaemonOnline.value && allSessions.value.length === 0) return t('session.empty_no_host_desc')
  if (allSessions.value.length === 0) return t('session.empty_no_session_desc')
  return t('session.empty_select_desc')
})
const isTerminalStatus = computed(() => ['exited', 'completed', 'error', 'killed'].includes(status.value))
// Daemon-created sessions can be resumed with their agent CLI even after completion,
// so the input box stays available as long as the daemon is online.
const isDaemonSession = computed(() => {
  const s = allSessions.value.find((x: any) => x.session_id === sessionId.value)
  return s?.source === 'daemon'
})
// Sub-agent sessions are read-only (no input box — continue in the parent session)
const selectedComposerHint = computed(() => listSelection?.session === sessionId.value && listSelection.owner === user.value?.id
  ? listSelection : undefined)
const cachedComposerRow = computed(() => cachedSessions.value.find(row => row.session_id === sessionId.value))
const isSubagent = computed(() => !!(currentSession.value?.is_subagent ?? selectedComposerHint.value?.isSubagent ?? cachedComposerRow.value?.is_subagent))

// Focused sub-agent detail view (?subagent=<agentId>): read-only full-screen
// replay of one sub-agent's conversation. The agent_id comes from the URL
// query (set when clicking a child row in any list); the authoritative
// title/agentType/token/status come from session_list's children[].
const focusedSubAgentId = computed(() => (route.query.subagent as string) || '')
const showSessionAgentPicker = computed(() => !isReadOnlyObserverSession.value && shouldShowSessionAgentPicker(
  currentSessionAgent.value,
  interactionCapabilities.value,
  isSubagent.value,
  !!focusedSubAgentId.value,
))
const sessionAgentDisabled = computed(() => sessionAgentSwitchDisabled(
  status.value,
  isDisconnected.value,
  sessionAgentSubmitting.value,
))
const focusedSubAgentInfo = computed(() => {
  if (!focusedSubAgentId.value) return null
  const p = allSessions.value.find((s: any) => s.session_id === sessionId.value)
  return p?.children?.find((c: any) => c.agentId === focusedSubAgentId.value) || null
})
// Token total for the focused sub-agent (input+output+cache+cacheCreate), from
// the authoritative session_list children[] entry.
const focusedSubAgentTokenTotal = computed(() => {
  const c: any = focusedSubAgentInfo.value
  if (!c) return 0
  return (c.tokenIn || 0) + (c.tokenOut || 0) + (c.tokenCache || 0) + (c.tokenCacheCreate || 0)
})
// Render source: the focused sub-agent's bucket when focusing, else parent messages.
const sourceMessages = computed<any[]>(() =>
  associateReplyRetries(focusedSubAgentId.value ? (subagentMessages.value[focusedSubAgentId.value] || []) : messages.value),
)
const timelineBeforeToolFilter = computed(() => {
  if (!cachedHistory.value.length) return codexReplyRows(sourceMessages.value)
  const local = messages.value.filter(row => row.__msg_id && !row.__echo_reconciled)
  return codexReplyRows(local.length ? [...cachedHistory.value, ...local] : cachedHistory.value)
})
const reasoningGroups = computed(() => groupReasoning(timelineBeforeToolFilter.value))
const reasoningState = reasoningDisclosure()
const renderMessages = computed(() => timelineBeforeToolFilter.value.filter(message => showsMobileMessage(message, showToolCalls.value)))
const replyRows = computed(() => projectReplies(renderMessages.value))
const replyWindow = useReplyWindow(replyRows, messagesEl, sessionId)
const visibleReplies = replyWindow.layout
// Cooler windows rebuild reducers. Preserve only the Vue keys for verified
// text identities, leaving the new reducer IDs and control state untouched.
const restoredNodeKeys = new WeakMap<object, string>()
function messageNodeKey(row: any) {
  return restoredNodeKeys.get(row) ?? row.id
}
function replyNodeKey(reply: ReplyGroup<any>) {
  const restored = restoredNodeKeys.get(reply.messages[0])
  return restored ? reply.kind + ':' + restored : reply.id
}
function restoreTextNodeKeys() {
  const keys = new Map<string, string | null>()
  for (const row of cachedHistory.value) {
    if (!row.reading_event_id || (row.type !== 'agent_text' && row.type !== 'user_text')) continue
    const key = row.type + ':' + row.reading_event_id
    keys.set(key, keys.has(key) ? null : messageNodeKey(row))
  }
  if (!keys.size) return
  for (const row of messages.value) {
    if (row.__msg_id || !row.reading_event_id) continue
    const key = row.type + ':' + row.reading_event_id
    const saved = keys.get(key)
    if (saved) {
      restoredNodeKeys.set(row, saved)
      keys.delete(key)
    }
  }
}
const lastQuestionForReply = computed(() => [...sourceMessages.value].reverse().find(m => m.role === 'user' && !m.retry_of_turn_id && (!m.deliveryStatus || m.deliveryStatus === 'accepted')))
const replyAgentLabel = computed(() => agentReplyLabel(focusedSubAgentId.value ? focusedSubAgentInfo.value?.agentType : currentSessionAgent.value || listedSessions.value.find(s => s.session_id === sessionId.value)?.agent_type))
// Resolve once per relevant message change, not once per footer field. Scanning
// the entire history for each reply makes every stream frame quadratic.
const latestReply = computed(() => {
  const pending = [...sourceMessages.value].reverse().find(m => m.role === 'user')
  if (pending?.retry_of_turn_id && !pending.turn_id && pending.deliveryStatus !== 'failed') return undefined
  const reply = replyRows.value.at(-1)
  return reply && (!reply.prompt || reply.prompt === lastQuestionForReply.value) ? reply : undefined
})
function isLatestReply(reply: ReplyGroup): boolean { return reply === latestReply.value }
// Weak keys retain only live projection/message objects. Vue tracks content
// mutations inside each computed, so snapshots and terminal text stay fresh
// while draft edits and another message's chunks reuse unchanged clean text.
const messageDisplayCache = new WeakMap<object, ComputedRef<string>>()
const replyDisplayCache = new WeakMap<ReplyGroup, ComputedRef<string>>()
function messageDisplayContent(message: any): string {
  let content = messageDisplayCache.get(message)
  if (!content) {
    content = computed(() => {
      if (message.role === 'user') return cleanContent(message.content, true)
      if (message.streaming) return cleanContent(message.content)
      return cleanWithSessionDiagrams(message.content || '', cleanContent)
    })
    messageDisplayCache.set(message, content)
  }
  return content.value
}
function replyDisplayContent(reply: ReplyGroup): string {
  let content = replyDisplayCache.get(reply)
  if (!content) {
    content = computed(() => cleanContent(replyText(reply)))
    replyDisplayCache.set(reply, content)
  }
  return content.value
}

// An appended prompt can split one logical turn into multiple reply groups.
// A status-only row may be elided by projectReplies. Preserve terminal truth
// by exact turn within the already routed main-session bucket.
const terminalByTurn = computed(() => {
  const result = new Map<string,string>()
  for (const row of sourceMessages.value) {
    if (row.type !== 'turn_status' || !row.turn_id || row.agent_id || row.actor_scope === 'subagent') continue
    if (['interrupted','failed','completed','abandoned'].includes(row.turn_status)) result.set(row.turn_id,row.turn_status)
  }
  return result
})
function statusForReply(reply: ReplyGroup): string {
  const projected = replyStatus(reply)
  if (!focusedSubAgentId.value) {
    // The next turn's running marker can arrive just before its user_text.
    // Prefer the reply's own content and prompt over adjacent status markers.
    const reversed = [...reply.messages].reverse()
    const turn = reversed.find(m=>m.type !== 'turn_status' && m.turn_id)?.turn_id ||
      reply.prompt?.turn_id || reversed.find(m=>m.turn_id)?.turn_id
    const terminal = turn && terminalByTurn.value.get(turn)
    if (terminal) return terminal
  }
  if (projected === 'waiting' || projected === 'failed') return projected
  if (isLatestReply(reply) && !focusedSubAgentId.value) {
    if (isTurnWorking.value) return 'streaming'
    if (completedBarVisible.value) return completedTurnStatus.value
  }
  return projected
}
watch(() => {
  const last = [...sourceMessages.value].reverse().find(m => m.type === 'agent_text')
  return { session: sessionId.value, agent: focusedSubAgentId.value, id: last?.id, content: last?.content }
}, (next, previous) => {
  if (next.session !== previous?.session || next.agent !== previous?.agent || autoScroll.value) hasUnreadReply.value = false
  else if (previous?.id !== undefined && (next.id !== previous.id || next.content !== previous.content)) hasUnreadReply.value = true
})
watch(autoScroll, value => {
  if (value) { hasUnreadReply.value = false; unreadApprovalId.value = '' }
})
const latestPrompt = computed(() => focusedSubAgentId.value ? null : latestSentPrompt(sourceMessages.value, cleanContent))
const promptReading = ref(false)
function beginPromptReading() {
  promptReading.value = true
  autoScroll.value = false
  replyWindow.reveal(latestPrompt.value?.id)
}
const promptAboveWindow = computed(() => {
  const id = latestPrompt.value?.id
  return !!id && visibleReplies.value.start > 0 && replyRows.value.slice(0, visibleReplies.value.start)
    .some(reply => reply.messages.some(row => String(row.id) === id))
})

const toolGrouping = computed(() => buildToolCallGrouping(renderMessages.value))
function toolGroupFor(message: any): any[] | undefined {
  return toolGrouping.value.groups.get(message)
}
// A single long reply can contain hundreds of collapsed tool steps. The
// group head owns those steps. Do not mount empty wrappers for each one.
function visibleReplyParts(reply: ReplyGroup<any>) {
  if (reply.messages.length < 32) return reply.messages
  return reply.messages.filter(row => !isToolGroupContinuation(row) || turnHeaderFor(row))
}
function isToolGroupContinuation(message: any): boolean {
  return toolGrouping.value.continuations.has(message)
}
// Projection happens only after the established root/subagent bucket selection.
// It is display-only; reducers and replay storage retain their original order.
const turnSegmentIdentityRegistry = new TurnSegmentIdentityRegistry()
const turnSegmentCollapseRegistry = new TurnSegmentCollapseRegistry()
const turnSegmentContext = computed(() => ({
  sessionId: sessionId.value || '', focusedAgentId: focusedSubAgentId.value || undefined,
}))
const turnCollapseRevision = ref(0)
const turnRows = computed(() => {
  const rows = turnSegmentIdentityRegistry.reconcile(projectTurns(renderMessages.value), turnSegmentContext.value)
  turnSegmentCollapseRegistry.reconcile(new Set(rows.flatMap(row => row.kind === 'turn' ? [row.id] : [])), turnSegmentContext.value)
  return rows
})
const turnMessageProjection = computed(() => {
  const rows = new Map<any, { row: any; main: boolean }>()
  for (const row of turnRows.value) {
    if (row.kind !== 'turn') continue
    const main = new Set(row.main)
    for (const message of row.messages) rows.set(message, { row, main: main.has(message) })
  }
  return rows
})
function turnHeaderFor(message: any) {
  const row = turnMessageProjection.value.get(message)?.row
  return row?.messages[0] === message ? row : null
}
function isAuxiliaryExpanded(segmentId?: string): boolean {
  void turnCollapseRevision.value
  return !segmentId || !turnSegmentCollapseRegistry.isCollapsed(segmentId, turnSegmentContext.value)
}
function toggleAuxiliary(segmentId?: string): void {
  if (!segmentId) return
  turnSegmentCollapseRegistry.toggle(segmentId, turnSegmentContext.value)
  turnCollapseRevision.value++
}
function isHiddenAuxiliary(message: any): boolean {
  const entry = turnMessageProjection.value.get(message)
  return !!entry && !entry.main && !isAuxiliaryExpanded(entry.row.id)
}
// Adjacent physical rows, rather than raw tool continuations, determine the reply gap.
const toolFollowupIDs = computed(() => {
  const result = new Set<string>()
  let previous: any
  for (const message of renderMessages.value) {
    if (isHiddenAuxiliary(message) || isToolGroupContinuation(message) || reasoningGroups.value.continuationHeads.has(String(message.id))) continue
    if (message.type === 'agent_text' && previous?.type === 'tool_call'
      && previous.tool !== 'AskUserQuestion' && !turnHeaderFor(message)) result.add(message.id)
    previous = message
  }
  return result
})
const evidenceFromProgress=ref(false)
const originDecision=ref<Decision>()
const readingOrigin=ref(false),originOffset=ref<number>()
const manualOrigin=ref('')
const originQuery=computed(()=>{
  if(manualOrigin.value)return manualOrigin.value
  const q=new URLSearchParams()
  for(const key of ['event_id','native_event_id','turn_id','row','daemon_id','request_id']){
    const v=route.query[key]
    if(typeof v==='string' && v)q.set(key,v)
  }
  if(q.has('event_id') || q.has('turn_id') || q.has('request_id') && !renderMessages.value.some(m=>m.request_id===q.get('request_id')))return q.toString()
  return ''
})
watch([sessionId,accessDenied,cachePrivacyBlocked],()=>{
  manualOrigin.value='';originDecision.value=undefined;readingOrigin.value=false;evidenceFromProgress.value=false
})
let evidenceAnchor:{container:HTMLElement,offset:number}|undefined
function closeOrigin(latest:boolean){
  const saved=evidenceFromProgress.value && !latest ? evidenceAnchor : undefined
  evidenceAnchor=undefined
  if(saved) void nextTick(()=>{
    const parent=messagesEl.value
    if(parent!==saved.container)return
    const card=parent.querySelector('.recap')
    if(card)parent.scrollTop+=card.getBoundingClientRect().top-saved.offset
  })
  manualOrigin.value=''
  originDecision.value=undefined;readingOrigin.value=false
  evidenceFromProgress.value=false
  const query={...route.query}
  for(const k of ['event_id','request_id','turn_id','row','daemon_id'])delete query[k]
  void router.replace({path:route.path,query})
  if(latest){continuity.cancelLanding();scrollToBottom()}
}
const requestDeepLinkId = computed(() => normalizeRequestId(route.query.request_id))
watch(
  [
    requestDeepLinkId,
    () => renderMessages.value.map((message: any) => `${message.request_id || ''}:${message.status || ''}`).join('|'),
  ],
  async ([requestId]) => {
    if (!requestId || route.query.event_id) return
    const target = renderMessages.value.find(row => row.request_id === requestId)
    if (target) replyWindow.reveal(String(target.id))
    await nextTick()
    if (!target || !messagesEl.value || requestDeepLinkId.value!==requestId ||
        !scrollToRequest(messagesEl.value, requestId)) return
    // Consume only after the rendered card was found. Changes to its state must
    // not re-scroll or disable subsequent trusted reading gestures.
    const query={...route.query}
    delete query.request_id
    void router.replace({path:route.path,query})
  },
  { immediate: true },
)
const composerAccess = computed(() => {
  if (currentSession.value?.team_binding || currentSession.value?.archived_at || archivedView.value || isSubagent.value || stoppedAt.value || personalTeamBinding.value || accessDenied.value || cachePrivacyBlocked.value || focusedSubAgentId.value) return 'readonly'
  const access = sessionComposerAccess(currentSession.value)
  if (access !== 'pending') return access
  const early = pendingControl.value.get(sessionId.value)
  if (early && sessionComposerAccess(early) !== 'pending') return sessionComposerAccess(early)
  if (selectedComposerHint.value) return selectedComposerHint.value.access
  const cached = cachedComposerRow.value
  const listed = Object.values(sidebarBuckets.value).flat().find(row => row.session_id === sessionId.value)
  return listed ? sessionComposerAccess(listed) : cached?.composer_hint || sessionComposerAccess(cached)
})
const canWriteWhenConnected = computed(() => composerAccess.value === 'writable')
const confirmedHostOnline = computed(() => {
  const host = currentHostId.value
  if (host && freshHostIds.value.has(host)) return daemons.value[host]?.online === true
  return freshSessionIds.value.has(sessionId.value) && currentSession.value?.daemon_online === true
})
const composerState = computed(() => ({
  editable: canWriteWhenConnected.value && !adoptionBlocksComposer.value,
  sendEnabled: bindingFresh.value && canWriteWhenConnected.value && !adoptionBlocksComposer.value && connected.value && confirmedHostOnline.value
    && freshSessionIds.value.has(sessionId.value) && sessionComposerAccess(currentSession.value) === 'writable'
    && !isDisconnected.value && !isPendingSession.value,
}))
const adoptionScope = computed(() => {
  const row = currentSession.value
  const daemonSource = row?.source === 'daemon' && (
    (row.control_mode === 'legacy_read_only' && row.capabilities?.length === 1 && row.capabilities[0] === 'history_sync')
    || sessionComposerAccess(row) === 'writable')
  if (!row || stoppedAt.value || !user.value?.id || !currentHostId.value || personalTeamBinding.value || isPendingSession.value
    || cachePrivacyBlocked.value || accessDenied.value || focusedSubAgentId.value || isSubagent.value
    || returnTeamSessionID.value || returnTeamID.value || row.parent_session_id
    || currentSessionAgent.value !== 'codex' || (row.source && row.source !== 'terminal' && !daemonSource)) return ''
  const endpoint = new URL(getRelayWs(), location.href)
  return JSON.stringify([endpoint.origin + endpoint.pathname, user.value.id, currentHostId.value, sessionId.value])
})
const { state:adoptionState, actions:adoptionActions, confirmed:adoptionConfirm, receipt:adoptionReceipt,
  blocksComposer:adoptionBlocksComposer, denied:adoptionDenied, notice:adoptionNotice, issue:issueAdoption } = useSessionAdoption(
  adoptionScope, sessionId, computed(() => sessionComposerAccess(currentSession.value) === 'writable'), () => {
    send({type:'list_sessions'}); requestSessionMeta()
  }, computed(() => freshSessionIds.value.has(sessionId.value) && confirmedHostOnline.value))
function focusAdoptedHistory() {
  if (!adoptionScope.value || !messagesEl.value || sessionComposerAccess(currentSession.value) !== 'writable') return
  messagesEl.value.tabIndex = -1
  messagesEl.value.focus({preventScroll:true})
}
const isComposerVisible = computed(() => !adoptionBlocksComposer.value && (!adoptionScope.value || sessionComposerAccess(currentSession.value) === 'writable') && composerAccess.value !== 'readonly' && (!isDisconnected.value || canWriteWhenConnected.value))
const lastSessionSync = ref('')
const protectedScope = (sid:string, host:string) => user.value?.id && host && sid
  ? draftScope(getRelayOrigin() || location.origin,getRelayWs(),user.value.id,host,sid) : ''
const verifiedDraftId = ref('')
watch([sessionId,draftOwner,currentHostId],()=>{
  verifiedDraftId.value = ''
  lastSessionSync.value = ''
},{flush:'sync'})
watch([bindingFresh, currentSession, currentHostId, () => freshSessionIds.value.has(sessionId.value), isComposerVisible], () => {
  if (bindingFresh.value && freshSessionIds.value.has(sessionId.value) && isComposerVisible.value &&
      sessionComposerAccess(currentSession.value) === 'writable' && !isPendingSession.value)
    verifiedDraftId.value = protectedScope(sessionId.value,currentHostId.value)
}, {immediate:true})
const personalDraftId = computed(() => !returnTeamID.value && !returnTeamSessionID.value && !isSubagent.value &&
  !focusedSubAgentId.value && sessionComposerAccess(currentSession.value) === 'writable' && isComposerVisible.value
  ? verifiedDraftId.value : '')
const { revision:editorRevision,saved:draftStatus,busy:draftBusy,alternatives:draftCopies,pending:pendingDrafts,settle:settleDraft,
  submit:freezeDraft,requiredSkill,replaceDraft,reloadDraft } = usePersonalDraft(personalDraftId,messageInput,()=>skillMentionSelection.value?.id,skillMentionComposing,draftBase)
watch(pendingDrafts,(items,old) => {
  if (items.some(item=>item.kind==='input' && !localSends.has(item.request) && !old.some(d=>d.request===item.request))) void recoverSendReceipts()
})
watch(sessionId,()=>{lastSessionSync.value=''})
function removeSessionDraft(sid:string) {
  const id = protectedScope(sid,allSessions.value.find(row=>row.session_id===sid)?.daemon_id)
  if (id) { storeStopIntent(id); void draftStore.remove(id).catch(()=>{}) }
}
const copiedDraft = ref('')
async function copyDraft(copy:{version:string;text:string}) {
  copiedDraft.value = ''
  try {
    await navigator.clipboard.writeText(copy.text)
    copiedDraft.value = copy.version
  } catch {
    // The text remains selectable over plain HTTP where Clipboard is absent.
    const element = document.activeElement?.previousElementSibling
    if (element?.tagName === 'PRE' && element.textContent === copy.text) window.getSelection()?.selectAllChildren(element)
  }
}
function restoreDraftCopy(copy: {text:string;skill?:string}) {
  skillMentionSelection.value = null
  requiredSkill.value = copy.skill || ''
  replaceDraft(copy)
}

const isUnmanagedReadOnlySession = computed(() => (adoptionBlocksComposer.value || composerAccess.value === 'readonly') && !accessDenied.value
  && !isSubagent.value && !focusedSubAgentId.value)
const unmanagedReadOnlyAgent = computed(() => agentDisplayName(currentSessionAgent.value || selectedComposerHint.value?.agent || cachedComposerRow.value?.agent_type || ''))
const waitingForComposer = computed(() => isComposerVisible.value && !isPendingSession.value && !composerState.value.sendEnabled)
const composerWaitStage = ref<'quiet' | 'connecting' | 'retry'>('quiet')
const composerAttempt = ref(0)
watch([waitingForComposer, sessionId, composerAttempt], ([waiting], _, cleanup) => {
  composerWaitStage.value = 'quiet'
  if (!waiting) return
  const notice = setTimeout(() => { composerWaitStage.value = 'connecting' }, 300)
  const retry = setTimeout(() => { composerWaitStage.value = 'retry' }, 5000)
  cleanup(() => { clearTimeout(notice); clearTimeout(retry) })
}, { immediate: true })
function retryComposerConnection() {
  composerAttempt.value++
  if (!connected.value) void connect()
  void refreshTeamBinding()
  send({ type: 'list_sessions' })
  send({ type: 'list_daemons' })
  requestSessionMeta()
}
const unmanagedReadOnlyDescription = computed(() => {
  if (isLegacyOpenCodeSession.value) return t('session.opencode_legacy_readonly')
  if (currentSessionAgent.value === 'zcode') return t('session.zcode_observer_readonly')
  return t('session.unmanaged_readonly_description', { agent: unmanagedReadOnlyAgent.value })
})
const messageBottomClearance = computed(() => isComposerVisible.value
  ? composerFloatClearance.value
  : (isDisconnected.value || isUnmanagedReadOnlySession.value ? (Math.max(composerHeight.value + 12, isMobile.value ? 128 : 96)) : 52))
// Keep the scroll box and its anchor unchanged while floating controls
// appear. Avoid painting or counting rows beneath their touch targets.
const readCutoff = computed(() => isMobile.value
  ? composerHeight.value + (messages.value.length && !autoScroll.value ? 44 : 0)
  : 0)
const canInput = computed(() => composerState.value.sendEnabled)
// Agent is actively generating (send button → stop button)
// Agent is actively working — includes 'waiting' (tool execution in progress),
// otherwise the timer would stop prematurely when a tool call is running.
const EXECUTING_SESSION_STATUSES = new Set(['running', 'busy', 'retry', 'waiting'])
function isExecutingStatus(value: unknown): boolean {
  return typeof value === 'string' && EXECUTING_SESSION_STATUSES.has(value)
}
const isTurnActive = computed(() => runtimeSnapshotReady.value && statusReady.value && isInProgressStatus(status.value))
const composerTurnActive = computed(() => runtimeSnapshotReady.value ? isTurnActive.value
  : isInProgressStatus(sessionRuntimeStatus(currentSession.value)))
const visibleForks = computed(() => {
  if (currentSessionAgent.value !== 'codex' || personalTeamBinding.value || currentSession.value?.team_binding || accessDenied.value ||
      focusedSubAgentId.value || cachePrivacyBlocked.value || isReadOnlyObserverSession.value) return []
  return forkRelations.value.filter(link => link.session_id && link.session_id !== sessionId.value &&
    !deniedSessions.value.has(link.session_id)).map(link => ({
      ...link, status: !connected.value || isDisconnected.value ? 'disconnected' : link.status,
    }))
})
const forkConflict = computed(() => composerTurnActive.value &&
  visibleForks.value.some(link => link.same_cwd && isInProgressStatus(link.status)))

const isExecuting = computed(() => runtimeSnapshotReady.value && statusReady.value && isExecutingStatus(status.value))
const pickerEffortLabel = (effort: string) => codexEffortLabel(effort, t)
const modelPickerScope = computed(() => JSON.stringify([user.value?.id, currentHostId.value, sessionId.value]))
const hasCodexModelPicker = computed(() => {
  const row = currentSession.value
  return currentSessionAgent.value === 'codex' && row?.source === 'daemon' && modelCommandListed.value
    && sessionComposerAccess(row) === 'writable' && !personalTeamBinding.value && !row.team_binding
    && !row.team_id && !row.shared && !row.share_id && !row.parent_session_id && !row.archived_at
    && browseScope.value.type === 'personal' && !returnTeamSessionID.value && !returnTeamID.value
    && !isSubagent.value && !focusedSubAgentId.value && !archivedView.value && !accessDenied.value && !cachePrivacyBlocked.value
})
const canChangeCodexModel = computed(() => hasCodexModelPicker.value && modelCatalogFresh.value
  && composerState.value.sendEnabled && !composerTurnActive.value && !awaitingStart.value)
const modelPickerDisabledReason = computed(() => {
  if (canChangeCodexModel.value) return ''
  if (!connected.value || isDisconnected.value) return t('session.daemon_offline')
  if (composerTurnActive.value || awaitingStart.value) return t('session.model_picker.busy')
  return t('session.composer_connecting')
})
function confirmCodexModel(model: string, effort: string) {
  currentModel.value = model
  currentEffort.value = effort
}
const isTurnWorking = computed(() => runtimeSnapshotReady.value && !isDisconnected.value && (isTurnActive.value || awaitingStart.value))

const showExecutionMark = computed(() => isTurnWorking.value && (isExecuting.value || awaitingStart.value))

// --- Turn timer (status bar above the input area) ---
// Fresh sends start the timer optimistically. Restored sessions start only from
// an authoritative turn_started_at, while transitions to a terminal state stop
// the timer after the whole turn (including tool calls) finishes.
const turnStartTime = ref<number | null>(null)   // 本轮开始时间戳
const turnElapsed = ref(0)                        // 实时计时（秒）
const lastTurnDuration = ref<number | null>(null) // 完成后的总耗时（秒）
const lastTurnEndedAt = ref('')                    // 服务端确认的本轮结束时刻
let turnTimer: ReturnType<typeof setInterval> | null = null
let sessionSwitching = false                        // true while switching sessions (suppress timer)
let resumeStartAt: number | null = null           // turn start recovered from replay (ms epoch)
let replayStatusResolved = false

function parseTurnStart(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const parsed = typeof value === 'number' ? value : new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

function sessionRuntimeStatus(meta: any): string {
  if (!meta) return ''
  let nextStatus = meta.statusEffective === 'disconnected'
    ? meta.status
    : (meta.statusEffective || meta.status)
  if (normalizedAgentType(meta) === 'opencode' && isExecutingStatus(nextStatus)) {
    const lastActivity = meta.last_activity_at || meta.created_at
    const ageMs = lastActivity ? Date.now() - new Date(lastActivity).getTime() : Infinity
    if (ageMs > 120000) nextStatus = 'idle'
  }
  return typeof nextStatus === 'string' ? nextStatus : ''
}

function applySessionRuntime(meta: any) {
  const nextStatus = sessionRuntimeStatus(meta)
  if (!nextStatus) return
  status.value = nextStatus
  statusReady.value = true
  resumeStartAt = isInProgressStatus(nextStatus) ? parseTurnStart(meta.turn_started_at) : null
}

function startTurnTimer(startAt?: number) {
  if (turnTimer) clearInterval(turnTimer)
  // startAt (ms) recovers accumulated time when resuming a running turn on
  // session switch; default (now) for a fresh turn triggered by sendMessage.
  turnStartTime.value = startAt ?? Date.now()
  lastTurnDuration.value = null
  lastTurnEndedAt.value = ''
  turnElapsed.value = Math.floor((Date.now() - turnStartTime.value) / 1000)
  turnTimer = setInterval(() => {
    if (turnStartTime.value) {
      turnElapsed.value = Math.floor((Date.now() - turnStartTime.value) / 1000)
    }
  }, 1000)
}
function stopTurnTimer() {
  if (turnTimer) { clearInterval(turnTimer); turnTimer = null }
  if (turnStartTime.value) {
    lastTurnDuration.value = Math.floor((Date.now() - turnStartTime.value) / 1000)
  }
}
function discardTurnTimer() {
  if (turnTimer) { clearInterval(turnTimer); turnTimer = null }
  turnStartTime.value = null
  turnElapsed.value = 0
  lastTurnDuration.value = null
}
// Drive timing from the whole turn, including approval and question waits.
// Gated by sessionSwitching so status snapshots received during initial load /
// session switch don't start the timer. The authoritative turn start is
// recovered from replay_end and must be present before a historical timer runs.
// NOTE: no { immediate: true } — that would fire before sessionSwitching is
// set in onMounted, starting a zero-based timer that competes with the
// replay_end recovery.
watch(() => isTurnActive.value, (exec, prev) => {
  if (sessionSwitching) return
  if (exec && !prev) {
    const startAt = resumeStartAt
    resumeStartAt = null
    if (!turnTimer && startAt !== null && !isDisconnected.value) startTurnTimer(startAt)
  }
  else if (!exec && prev) stopTurnTimer()
})
watch(isDisconnected, disconnected => {
  if (!disconnected) return
  if (isTurnActive.value || awaitingStart.value) discardTurnTimer()
  awaitingStart.value = false
})

// Last agent_text usage (output tokens for the completed bar). Reuses the same
// reverse-scan pattern as buildCostMessage.
const lastAgentUsage = computed(() => {
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const u = (messages.value[i] as any).usage
    if (u) return u
  }
  return null
})
const hasLastAgentReply = computed(() =>
  messages.value.some((m: any) => m.type === 'agent_text'))
// Retry requires a durable question identity, including in the legacy footer.
const hasLastUserPrompt = computed(() => {
  const prompt = [...messages.value].reverse().find((m: any) => m.role === 'user' && m.content && m.deliveryStatus !== 'failed')
  return Boolean(prompt && (prompt.retry_of_turn_id || prompt.turn_id))
})
// Refresh recovery: a finished session (idle/completed/exited/…) loses
// lastTurnDuration on reload (it's runtime-only, not in replay). Still surface
// the "completed" bar — check + label + tokens + copy — as long as history has
// an agent reply. Precise duration is omitted (not recomputed from events).
const completedBarVisible = computed(() => {
  if (isTurnActive.value || awaitingStart.value || isDisconnected.value) return false
  return ['idle', 'completed', 'exited', 'error', 'killed'].includes(status.value) && (lastTurnDuration.value !== null || hasLastAgentReply.value)
})
const completedTurnStatus = computed(() => {
  const latest = [...messages.value].reverse().find((message: any) => message.turn_status)?.turn_status
  return ['interrupted', 'failed', 'abandoned'].includes(latest || '') ? latest : 'completed'
})
// A reload has no in-memory transition to populate lastTurnEndedAt. In that
// case the materialized session activity time is the persisted end timestamp.
const completedTurnEndedAt = computed(() => lastTurnEndedAt.value || (
  completedBarVisible.value ? currentSession.value?.last_activity_at || '' : ''
))

function fmtTokens(n: number): string {
  return formatTokenCount(n)
}
function formatDateTime(ts: string): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number) => value.toString().padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// Copy the last agent_text reply (already clean Markdown source) to clipboard.
const replyCopied = ref(false)
let replyCopyTimer: ReturnType<typeof setTimeout> | null = null
function copyLastReply() {
  const last = replyRows.value.filter(row => row.kind === 'reply').at(-1)
  if (last) navigator.clipboard.writeText(replyText(last)).catch(() => {})
}

// A retry is an explicit new attempt linked to the original question.
function retryLastPrompt() {
  if (!canInput.value || isTurnWorking.value || awaitingStart.value) return
  const prompt = [...messages.value].reverse().find((m: any) => m.role === 'user' && m.content && m.deliveryStatus !== 'failed') as any
  if (!prompt) return
  const rootTurn = prompt.retry_of_turn_id || prompt.turn_id
  if (!rootTurn) return
  const selected: SkillMentionItem | undefined = prompt.__skill_mention
  if (currentSessionAgent.value === 'codex' && !prompt.content.trimStart().startsWith('/')
    && (selected || skillMentionNames(prompt.content, skillCatalogNames.value).size)) {
    if (messageInput.value.trim()) {
      skillMentionError.value = t('session.skill_mention_retry_draft')
      return
    }
    messageInput.value = prompt.content
    skillMentionSelection.value = selected ?? null
    nextTick(() => inputEl.value?.focus())
    return
  }
  sendPromptText(prompt.content, undefined, rootTurn)
}

const daemonName = computed(() => {
  const id = currentHostId.value
  if (id) {
    const d = daemons.value[id] || cachedHosts.value[id]
    if (d) return d.daemon_alias || d.hostname || id.slice(0, 8)
    const s = listedSessions.value.find((s: any) => s.daemon_id === id)
    return s?.daemon_alias || s?.hostname || id.slice(0, 8)
  }
  const s = listedSessions.value.find((s: any) => s.session_id === sessionId.value)
  return s?.daemon_alias || s?.hostname || s?.daemon_id?.slice(0, 8) || t('session.unknown_host')
})

const toolbarContextParts = computed(() => {
  const parts = [currentSessionAgent.value ? agentDisplayName(normalizedAgentType(currentSession.value)) : '', daemonName.value]
  if (!focusedSubAgentId.value && currentModel.value) parts.push(currentModel.value)
  if (!focusedSubAgentId.value && effortVisible.value && effortLabel.value) parts.push(effortLabel.value)
  return parts.filter(Boolean)
})

const sessionTitle = computed(() => {
  const s = listedSessions.value.find(s => s.session_id === sessionId.value)
  return s?.title
})

const mobileSessionTitle = computed(() => focusedSubAgentId.value
  ? focusedSubAgentInfo.value?.title || focusedSubAgentId.value.slice(0, 8)
  : sessionTitle.value || sessionId.value?.slice(0, 8) || '')

watch([mobileSessionTitle, daemonName, currentHostId, status, toolbarStatusLabel], () => {
  setSessionHeader({
    title: mobileSessionTitle.value,
    host: daemonName.value,
    hostId: currentHostId.value,
    status: status.value,
    statusLabel: toolbarStatusLabel.value,
  })
}, { immediate: true })

const statusSubtext = computed(() => isDaemonOnline.value ? t('session.status.connected') : t('session.status.waiting'))

// Context token usage — from the last agent_text message that carried usage.
// lastUsage holds the most recent token usage seen for this session, set from
// any event carrying usage (incl. usage-only carriers like opencode step-finish /
// codex token_count that have no text and thus no message to attach to). Reset on
// session switch. effectiveUsage prefers it, falling back to scanning messages.
const lastUsage = ref<any>(null)
function effectiveUsage(): any {
  if (lastUsage.value) return lastUsage.value
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const u = (messages.value[i] as any).usage
    if (u) return u
  }
  return null
}

const contextTokens = computed(() => {
  const u = effectiveUsage()
  if (u) {
    const total = (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.cache_create_tokens || 0)
    return formatTokenCount(total)
  }
  return ''
})

const contextTooltip = computed(() => {
  const u = effectiveUsage()
  if (u) {
    const parts: string[] = []
    if (u.input_tokens) parts.push(`${t('session.context_input')}: ${u.input_tokens.toLocaleString()}`)
    if (u.output_tokens) parts.push(`${t('session.context_output')}: ${u.output_tokens.toLocaleString()}`)
    if (u.cache_read_tokens) parts.push(`${t('session.context_cache_read')}: ${u.cache_read_tokens.toLocaleString()}`)
    if (u.cache_create_tokens) parts.push(`${t('session.context_cache_create')}: ${u.cache_create_tokens.toLocaleString()}`)
    return parts.length ? t('session.context_usage') + '\n' + parts.join('\n') : ''
  }
  return ''
})

// P1a: parent total tokens (includes subagent tokens) from session_list
const parentTotalTokens = computed(() => {
  const s = allSessions.value.find((s: any) => s.session_id === sessionId.value)
  return (s as any)?.totalTokens ?? null
})
function fmtTk(n: number) {
  return formatTokenCount(n)
}

const milestones = computed(() => {
  const ms: any[] = []
  const s = allSessions.value.find(s => s.session_id === sessionId.value)
  if (!s) return ms
  if (s.created_at) ms.push({ label: t('session.milestone_created'), time: formatTime(s.created_at), state: 'active' })
  ms.push({ label: t('session.status.running'), time: formatTime(s.last_activity_at || s.created_at), state: status.value === 'running' || status.value === 'busy' || status.value === 'retry' ? 'current' : 'active' })
  ms.push({ label: statusLabel.value, time: '—', state: isTerminalStatus.value ? 'active' : '' })
  return ms
})

let resumeCopyTimer: ReturnType<typeof setTimeout> | null = null
function copySessionId() { return copyId(sessionId.value) }

// session-resume-command: copy `cd "<cwd>" && <agent resume <sid>>` for terminal handoff
function copyResumeCmd() {
  if (archivedView.value || currentSession.value?.archived_at) return
  const s = allSessions.value.find((x: any) => x.session_id === sessionId.value)
  if (!s) return
  const cmd = buildResumeCommand({
    agent: (s as any).agent,
    agent_type: (s as any).agent_type,
    cwd: (s as any).cwd,
    session_id: sessionId.value,
  })
  // ZCode observer sessions have no resume command; suppress the copy action.
  if (!cmd) return
  navigator.clipboard.writeText(cmd).then(() => {
    resumeCopied.value = true
    if (resumeCopyTimer) clearTimeout(resumeCopyTimer)
    resumeCopyTimer = setTimeout(() => { resumeCopied.value = false }, 2000)
  }).catch(() => {})
}

function formatTime(ts: string): string {
  if (!ts) return '—'
  const d = new Date(ts)
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0')
}

function cleanContent(text: string, literalUser = false): string {
  if (!text) return ''
  if (literalUser) {
    // Keep ordinary input byte-for-byte, including whitespace, angle brackets
    // and Markdown. Claude command envelopes begin with a provider tag.
    text = text.replace(/(?:^|\r\n|\r|\n)<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>\s*$/, '')
    if (!/^\s*<(?:command-(?:name|message|args)|local-command-(?:caveat|stdout|stderr))>/.test(text)) return text
  }
  text = text.replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>\s*/g, '')

  // Slash command: Claude Code records the command as <command-name>/<command-message>/
  // <command-args> tags — these wrap the whole user message. iOS's sanitizeUserMessage
  // extracts command-name as the display text; mirror it here so the user bubble shows
  // "/compact" instead of an empty shell (the old code stripped every tag → empty).
  if (text.includes('<command-name>') || text.includes('<command-message>')) {
    const nameMatch = text.match(/<command-name>([\s\S]*?)<\/command-name>/)
    const msgMatch = text.match(/<command-message>([\s\S]*?)<\/command-message>/)
    const name = (nameMatch?.[1] ?? '').trim()
    const msg = (msgMatch?.[1] ?? '').trim()
    // Show only command-name (e.g. "/model"). command-message is a redundant
    // command identifier (e.g. "model"), not a useful description — appending it
    // produced "/model\nmodel". Aligns with iOS sanitizeUserMessage.
    if (name || msg) {
      return name || msg
    }
  }

  // Strip command/local-command tags and keep their visible body.
  text = text
    .replace(/<command-name>.*?<\/command-name>\s*/gs, '')
    .replace(/<command-message>.*?<\/command-message>\s*/gs, '')
    .replace(/<command-args>.*?<\/command-args>\s*/gs, '')
    .replace(/<local-command-caveat>.*?<\/local-command-caveat>\s*/gs, '')
    .replace(/<local-command-stdout>(.*?)<\/local-command-stdout>/gs, '$1')
    .replace(/<local-command-stderr>(.*?)<\/local-command-stderr>/gs, '$1')
  return literalUser ? text : text.replace(/<[^>]+>/g, '').trim()
}

function exitReasonLabel(reason: string): string {
  const labels: Record<string, string> = { user_interrupt: t('workspace.user_interrupted'), normal_exit: t('workspace.normal_exit'), process_crash: t('workspace.process_crash'), signal_kill: t('workspace.terminated'), unknown: t('session.status.exited') }
  return labels[reason] || reason
}

function emitNewSession() { showNewSession.value = true }

function scrollToBottom() {
  replyWindow.reveal()
  cachedReadingAnchor = undefined
  promptReading.value = false
  if (messagesEl.value) { messagesEl.value.scrollTop = messagesEl.value.scrollHeight; autoScroll.value = true }
}

let composerResizeObserver: ResizeObserver | null = null
function setComposerHeight(height: number) {
  const nextHeight = Math.max(0, Math.ceil(height))
  if (nextHeight === composerHeight.value) return
  composerHeight.value = nextHeight
  if (autoScroll.value) nextTick(() => { if (autoScroll.value) scrollToBottom() })
}

// The composer overlays the message stream. Measure its live height so a
// manually resized textarea never covers the final message.
watch(composerEl, (element) => {
  composerResizeObserver?.disconnect()
  composerResizeObserver = null
  composerHeight.value = 0
  if (!element || typeof ResizeObserver === 'undefined') return
  composerResizeObserver = new ResizeObserver((entries) => {
    // Some WebViews report only the content rectangle. Keep padding,
    // safe area and borders in the scroll clearance on that path too.
    const entry = entries[0]
    setComposerHeight(entry?.borderBoxSize?.[0]?.blockSize ??
      Math.max(element.getBoundingClientRect().height, entry?.contentRect.height ?? 0))
  })
  composerResizeObserver.observe(element, { box: "border-box" })
  setComposerHeight(element.getBoundingClientRect().height)
}, { flush: 'post' })

let sessionAgentListTimer: ReturnType<typeof setTimeout> | null = null
let sessionAgentSwitchTimer: ReturnType<typeof setTimeout> | null = null
function requestSessionAgents() {
  if (isReadOnlyObserverSession.value) return
  if (!showSessionAgentPicker.value || sessionAgentsLoading.value) return
  sessionAgentsLoading.value = true
  sessionAgentError.value = ''
  const sent = send({ type: 'list_session_agents', session_id: sessionId.value })
  if (!sent) {
    sessionAgentsLoading.value = false
    sessionAgentError.value = 'Agent list unavailable'
    return
  }
  if (sessionAgentListTimer) clearTimeout(sessionAgentListTimer)
  sessionAgentListTimer = setTimeout(() => {
    sessionAgentsLoading.value = false
    sessionAgentError.value = 'Agent list unavailable'
  }, 10000)
}

function requestSessionAgentSwitch(name: string) {
  if (isReadOnlyObserverSession.value) return
  if (!name || name === currentOpenCodeAgent.value || sessionAgentDisabled.value) return
  sessionAgentSubmitting.value = true
  sessionAgentError.value = ''
  const sent = send({
    type: 'set_session_agent',
    session_id: sessionId.value,
    agent_name: name,
    request_id: `agent-${Date.now()}`,
  })
  if (!sent) {
    sessionAgentSubmitting.value = false
    sessionAgentError.value = 'Agent switch failed'
    return
  }
  if (sessionAgentSwitchTimer) clearTimeout(sessionAgentSwitchTimer)
  sessionAgentSwitchTimer = setTimeout(() => {
    sessionAgentSubmitting.value = false
    sessionAgentError.value = 'Agent switch failed'
  }, 15000)
}

function prependOlderReplayEvents(events: any[]) {
  if (events.length === 0) return
  const tempMsgs: any[] = []
  const tempSubagent: Record<string, any[]> = {}
  for (const evt of events) {
    processEvent(evt, tempMsgs, tempSubagent, true)
  }
  if (tempMsgs.length) {
    const existingPartKeys = new Set(messages.value.map((message: any) => message.partKey).filter(Boolean))
    const uniqueTemp = withoutExistingUserMessages(tempMsgs, messages.value).filter((message: any) => !message.partKey || !existingPartKeys.has(message.partKey))
    messages.value = prependStreamHistory(uniqueTemp, messages.value)
  }
  for (const [agentId, bucket] of Object.entries(tempSubagent)) {
    if (!subagentMessages.value[agentId]) subagentMessages.value[agentId] = []
    const current = subagentMessages.value[agentId]
    subagentMessages.value[agentId] = prependStreamHistory(withoutExistingUserMessages(bucket, current), current)
  }
  const readingAnchor = olderReadingAnchor
  nextTick(() => {
    if (!messagesEl.value) return
    if (restoreHistoryReadingAnchor(readingAnchor)) return
    const delta = messagesEl.value.scrollHeight - olderReplayScrollHeight
    messagesEl.value.scrollTop = olderReplayScrollTop + delta
  })
}

function replaySessionTrustContext(): ReplaySessionTrustContext {
  return {
    key: `${sessionId.value || ''}::${focusedSubAgentId.value || ''}`,
    currentSessionId: sessionId.value || '',
  }
}

// Unified history loader: clears local message state and requests the first
// backward page. In focused-sub-agent mode it sends `replay_subagent` (relay
// filters events by agent_id); otherwise the regular parent-session `replay`.
// Shared by onMounted and the loadKey watcher so every entry/exit/switch path
// is consistent.
function resolveDefaultSession() {
  if (showNewSession.value) return false
  const first = archivedView.value ? archivedSessions.value.find(item => !!item.archived_at) : visibleSessions.value[0]
  if (first) router.replace({ path: `/session/${first.session_id}`, ...(archivedView.value ? {query:{...route.query,view:'archived'}} : {}) })
  return !!first
}
watch(showNewSession, open => { if (!open && sessionId.value === 'default') resolveDefaultSession() })

// Local sends remain receipt-addressable while the authoritative page rebuilds.
const replayLocalMessages = new Set<any>()
function settleReplayLocalMessage(message: any, target: any[], canonicalEcho = true) {
  if (canonicalEcho && !message.__expects_receipt && currentSessionAgent.value !== 'opencode') acceptLocalSend(message)
  if (!replayLocalMessages.delete(message)) return
  const index = target.indexOf(message)
  if (index >= 0) target.push(...target.splice(index, 1))
}

function loadHistory(allowPreview = true, switching = false) {
  cancelSwitchRequest()
  pendingResume = undefined
  warmPages = []
  clearLiveText()
  historyLoadStart = switching && sidebarNavigation?.id === sessionId.value ? sidebarNavigation.start : performance.now()
  sidebarNavigation = undefined
  resetLatest()
  const savedHistory = hydrateHistoryPreview(allowPreview)
  pageCapture = previewOwner ? new HistoryPageCapture() : undefined
  clearTaskSnapshotTimer()
  taskSnapshotError.value = false
  taskSnapshotReqId = -1
  waitingForReplayAdmission = undefined
  if (historyPageTimer) clearTimeout(historyPageTimer)
  clearHistorySlowTimer()
  isSlowLoading.value = false
  if (sessionId.value === 'default') {
    historyViewportFill.cancel()
    isLoading.value = false
    isLoadingBackward.value = false
    hasMore.value = false
    sessionSwitching = false
    if (!resolveDefaultSession()) send({ type: 'list_sessions' })
    return
  }
  clearAllToolTimeouts()
  pendingToolResults = new Map()
  contentStreams = new ContentStreamAssembler()
  fileChangeReducer = createAgentFileChangeReducer()
  timelineDirty = false
  liveContentBatcher.reset(loadKey.value)
  replayLocalMessages.clear()
  for (const row of messages.value) {
    if (row.__msg_id && !row.__echo_reconciled && !localSends.has(row.__msg_id)) {
      localSends.set(row.__msg_id, { session: sessionId.value, message: row })
    }
  }
  const localMessages = [...localSends.values()].filter(item => item.session === sessionId.value && !item.message.__echo_reconciled)
  messages.value = focusedSubAgentId.value ? [] : localMessages.map(item => item.message)
  for (const message of messages.value) replayLocalMessages.add(message)
  subagentMessages.value = {}
  childrenToken.value = {}
  replayReqId.value++
  isLoading.value = true
  historySlowTimer = setTimeout(() => {
    if (isLoading.value) isSlowLoading.value = true
  }, HISTORY_SLOW_THRESHOLD_MS)
  loadedMinId.value = 0
  isLoadingBackward.value = false
  hasMore.value = false
  resetReplayTrustBuffers()
  beginHistoryFill({ mode: 'initial', baselineContentHeight: 0 })
  const request = replayReqId.value
  const key = loadKey.value
  const issue = () => {
    switchTimer = undefined
    if (request !== replayReqId.value || key !== loadKey.value || accessDenied.value) return
    if (switching) {
      if (!focusedSubAgentId.value) send({ type: 'list_sessions' })
      if (!isFileSession.value) void refreshSessionDocuments()
    }
    if (focusedSubAgentId.value) {
      startInitialReplay({ type: 'replay_subagent', session_id: sessionId.value, agent_id: focusedSubAgentId.value, limit: pageSize.value, req_id: replayReqId.value })
    } else {
      taskSnapshotReqId = replayReqId.value
      startInitialReplay({ type: 'replay', session_id: sessionId.value, req_id: replayReqId.value, task_snapshot: true, web_history: true, lazy_tool_results: true,
        ...(savedHistory ? { direction: 'forward', last_seq: savedHistory.pages.at(-1)!.proof.last,
          resume_from: savedHistory.pages.map(page => page.proof), limit: pageSize.value }
          : { direction: 'backward', limit: initialPageSize.value }) })
      try {
        if (!stoppedAt.value) {
          send({ type: 'list_commands', session_id: sessionId.value })
          requestInvocations()
        }
      } catch (error) {
        console.warn('[session-history] auxiliary request failed', { operation: 'list_commands', error })
      }
      requestSessionMeta()
    }
  }
  const delay = switching ? switchDelay() : 0
  if (delay) switchTimer = setTimeout(issue, delay)
  else issue()
}

function clearHistorySlowTimer() {
  if (historySlowTimer) clearTimeout(historySlowTimer)
  historySlowTimer = null
}

function retryHistory() {
  loadHistory(!!cachedHistory.value.length && historyReadFailed.value)
}

function finishHistoryViewportFill(mode = historyViewportFill.mode, publishAcceptedPage = isLoadingBackward.value): void {
  // A failed or timed-out older page cannot invalidate an accepted newest page.
  if (publishAcceptedPage && !historyCacheReady.value && !cachePrivacyBlocked.value) {
    publishHistoryPreview()
    saveHistoryPreview()
  }
  if (historyPageTimer) clearTimeout(historyPageTimer)
  if (isMobile.value) mobileHistoryNeedsGesture = true
  historyViewportFill.cancel()
  isLoading.value = false
  isLoadingBackward.value = false
  clearHistorySlowTimer()
  isSlowLoading.value = false
  if (mode === 'initial' || mode === 'resize') nextTick(() => { if (autoScroll.value) scrollToBottom() })
}

function requestOlderHistoryPage(cursor: number, limit = pageSize.value): boolean {
  const element = messagesEl.value
  olderReadingAnchor = historyReadingAnchor()
  if (!autoScroll.value && olderReadingAnchor) replyWindow.reveal(olderReadingAnchor.id)
  if (element) {
    olderReplayScrollHeight = element.scrollHeight
    olderReplayScrollTop = element.scrollTop
  }
  isLoadingBackward.value = true
  pageCapture = warmPages && previewOwner ? new HistoryPageCapture() : undefined
  replayReqId.value++
  const sent = focusedSubAgentId.value
    ? send({
        type: 'replay_subagent', session_id: sessionId.value, agent_id: focusedSubAgentId.value,
        last_seq: cursor, limit, req_id: replayReqId.value,
      })
    : send({
        type: 'replay', session_id: sessionId.value, direction: 'backward', web_history: true, lazy_tool_results: true,
        last_seq: cursor, limit, req_id: replayReqId.value,
      })
  if (!sent) {
    finishHistoryViewportFill()
    historyFeedback.value = t('session.history_partial_failure')
  } else armHistoryPageTimeout()
  return sent
}

function nextHistoryLayoutFrame(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => resolve()))
}

// Only rendered conversation blocks count toward the desktop first screen. The
// scroll container also includes banners, loading feedback and composer clearance.
function renderedTimelineHeight(element: HTMLElement): number {
  const blocks = element.querySelectorAll<HTMLElement>('.unified-reply, .session-timeline-entry > *')
  let top: number | undefined
  for (const block of blocks) {
    const rect = block.getBoundingClientRect()
    if (rect.height > 0) { top = rect.top; break }
  }
  if (top === undefined) return 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    const rect = blocks[i].getBoundingClientRect()
    if (rect.height > 0) return Math.max(0, rect.bottom - top)
  }
  return 0
}

async function settleHistoryReplayPage(msg: any): Promise<void> {
  const requestId = replayReqId.value
  const context = loadKey.value
  const mode = historyViewportFill.mode
  await nextTick()
  await nextHistoryLayoutFrame()
  await nextHistoryLayoutFrame()
  if (requestId !== replayReqId.value || context !== loadKey.value) return

  const element = messagesEl.value
  const replayCursor = normalizeReplayCursor(msg.last_seq)
  const reading = cachedReadingAnchor ?? (cachedHistory.value.length && !autoScroll.value ? historyReadingAnchor() : undefined)
  const preview = reading && cachedHistory.value.find(row => row.id === reading.id)
  const needsAnchor = !evidenceEntry && preview && !replayMatch(preview)
  const desktopInitial = mode === 'initial' && !isMobile.value && !focusedSubAgentId.value
  const visibleHeight = desktopInitial && !cachedHistory.value.length && element ? renderedTimelineHeight(element) : undefined
  const decision = historyViewportFill.recordPage({
    viewportHeight: element?.clientHeight ?? 0,
    contentHeight: visibleHeight ?? element?.scrollHeight ?? 0,
    hasMore: hasMore.value,
    cursor: replayCursor,
    minimumVisibleMessages: needsAnchor ? Infinity : cachedHistory.value.length ? Math.max(20, Math.ceil((element?.clientHeight || window.innerHeight) / 40) + 8) : undefined,
    visibleMessages: (() => {
      const visible = sourceMessages.value.filter(message => showsMobileMessage(message, showToolCalls.value))
      const groups = buildToolCallGrouping(visible)
      const reasoning = groupReasoning(sourceMessages.value)
      return visible.filter(message => loadedHistoryIDs.has(String(message.id)) && !isHiddenAuxiliary(message) && !groups.continuations.has(message) && !reasoning.continuationHeads.has(String(message.id))).length
    })(),
  })
  if (decision.kind === 'continue') {
    const stillSparse = isLoadingBackward.value && visibleHeight !== undefined && element && visibleHeight < element.clientHeight * 0.6
    requestOlderHistoryPage(decision.cursor, stillSparse ? 100 : pageSize.value)
    return
  }
  if (['page_limit_reached', 'time_limit_reached'].includes(decision.reason)) {
    historyFeedback.value = t('session.history_continue')
  } else if (['invalid_cursor', 'cursor_did_not_advance'].includes(decision.reason)) {
    historyFeedback.value = t('session.history_partial_failure')
  }
  finishHistoryViewportFill(mode, true)
}

watch(messagesEl, (element) => {
  historyViewportResizeObserver?.disconnect()
  historyViewportResizeObserver = null
  if (historyViewportResizeTimer) clearTimeout(historyViewportResizeTimer)
  historyViewportResizeTimer = null
  settledHistoryViewportHeight = 0
  historyViewportWidth = element?.clientWidth ?? 0
  fullscreenReadingPosition = undefined
  if (!element || typeof ResizeObserver === 'undefined') return

  historyViewportResizeObserver = new ResizeObserver((entries) => {
    replyWindow.resize()
    const width = element.clientWidth
    const widthChanged = historyViewportWidth !== width
    historyViewportWidth = width
    if (widthChanged && sessionFullscreen.value) {
      // Rewrapping changes the message heights above the viewport.
      if (autoScroll.value) scrollToBottom()
      else if (fullscreenReadingPosition?.context === loadKey.value) {
        restoreHistoryReadingAnchor(fullscreenReadingPosition.anchor, true)
        rememberFullscreenReadingPosition()
      }
    }
    const observedHeight = entries[0]?.borderBoxSize?.[0]?.blockSize ?? element.clientHeight
    if (!Number.isFinite(observedHeight) || observedHeight <= 0) return
    if (historyViewportResizeTimer) clearTimeout(historyViewportResizeTimer)
    historyViewportResizeTimer = setTimeout(() => {
      historyViewportResizeTimer = null
      if (messagesEl.value !== element) return
      const previousViewportHeight = settledHistoryViewportHeight
      settledHistoryViewportHeight = element.clientHeight
      const eligible = shouldStartHistoryResizeFill({
        previousViewportHeight,
        viewportHeight: element.clientHeight,
        contentHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
        hasMore: hasMore.value,
        hasCursor: loadedMinId.value > 0,
        isLoading: isLoading.value || isLoadingBackward.value || (isMobile.value && !!historyViewportFill.mode),
      })
      if (!eligible) return
      beginHistoryFill({
        mode: 'resize',
        baselineContentHeight: element.scrollHeight,
        requestedCursor: loadedMinId.value,
      })
      requestOlderHistoryPage(loadedMinId.value)
    }, 400)
  })
  historyViewportResizeObserver.observe(element)
}, { flush: 'post' })

function requestSessionMeta() {
  if (sessionId.value === 'default') return false
  try {
    metaGeneration=controlGeneration
    metaScope=receiptScope.value || ''
    executionEvidence.value=undefined
    metaRequestId = `session-meta-${createClientId()}`
    return send({
      type: 'get_session_meta',
      session_id: sessionId.value,
      request_id: metaRequestId,
    })
  } catch (error) {
    console.warn('[session-history] auxiliary request failed', { operation: 'get_session_meta', error })
    return false
  }
}

let historyTouchStartY: number | null = null
function onHistoryWheel(event: WheelEvent) {
  evidenceEntry = false
  cachedReadingAnchor = undefined
  promptReading.value = false
  if (event.deltaY < 0 && !isLoadingBackward.value && !isLoading.value) {
    mobileHistoryNeedsGesture = false
    onMessagesScroll()
  }
}
function onHistoryTouchStart(event: TouchEvent) {
  evidenceEntry = false
  cachedReadingAnchor = undefined
  promptReading.value = false
  historyTouchStartY = event.touches[0]?.clientY ?? null
}
function onHistoryTouchEnd(event: TouchEvent) {
  const end = event.changedTouches[0]?.clientY
  if (historyTouchStartY !== null && end !== undefined && end - historyTouchStartY > 24 && !isLoadingBackward.value && !isLoading.value) {
    mobileHistoryNeedsGesture = false
    onMessagesScroll()
  }
  historyTouchStartY = null
}
function onMessagesScroll() {
  if (!messagesEl.value || cachedReadingAnchor) return
  // A resize can clamp scrollTop before its observer restores the reading position.
  if (historyViewportResizeObserver && sessionFullscreen.value && messagesEl.value.clientWidth !== historyViewportWidth) return
  if (replyWindow.onScroll()) {
    // A scrollbar jump can land in the top spacer. Mount that range before
    // taking the reading anchor for any backward request.
    void nextTick(onMessagesScroll)
    return
  }
  const { scrollTop, scrollHeight, clientHeight } = messagesEl.value
  autoScroll.value = !readingOrigin.value && !promptReading.value && scrollHeight - scrollTop - clientHeight < 60
  rememberFullscreenReadingPosition()
  if (!isLoading.value && !isLoadingBackward.value) scheduleHistoryPreview()
  if (isMobile.value && historyViewportFill.mode) return
  if (isMobile.value && mobileHistoryNeedsGesture) {
    if (scrollTop >= 60) mobileHistoryNeedsGesture = false
    return
  }
  // session-history-pagination: scrolled to top → fetch older page (backward)
  // A jump to the progress card at the beginning of a page is not
  // a request to fetch older pages. Upward wheel/touch still loads them.
  if (scrollTop < 60 && (evidenceEntry || jumpingToProgress || originQuery.value || requestDeepLinkId.value)) return
  if (scrollTop < 60 && hasMore.value && !isLoadingBackward.value && !isLoading.value && loadedMinId.value > 0) {
    beginHistoryFill({
      mode: 'older',
      baselineContentHeight: scrollHeight,
      requestedCursor: loadedMinId.value,
    })
    requestOlderHistoryPage(loadedMinId.value)
  }
}

function focusResumeInput() { if (inputEl.value) { inputEl.value.focus() } }

function requestPermission(value: string) {
  if (!permissionCanChange.value) return
  const option = runtimePermissionOptions.value.find(x => x.value === value)
  if (!option || option.disabled) return
  if (option.dangerous && !window.confirm(t('session.permission.dangerous_confirm'))) return
  const permission: PermissionConfig = currentSessionAgent.value === 'codex'
    ? expandCodexPreset(value as any)
    : currentSessionAgent.value === 'dsh' ? { agent: 'dsh', preset: value } : { agent: 'claude-code', mode: value as ClaudeMode }
  pendingPermission.value = permission
  permissionError.value = ''
  send({ type: 'set_permission_config', session_id: sessionId.value, permission })
  if (permissionTimer) clearTimeout(permissionTimer)
  permissionTimer = setTimeout(() => {
    pendingPermission.value = undefined
    permissionError.value = t('session.permission.failed')
    requestSessionMeta()
  }, 10000)
}

// Codex shares a process with other threads. A second tap must never close it.
const stopEscalated = ref(false)
const stopRequestId = ref('')
const isCodexStop = computed(() => currentSessionAgent.value === 'codex')
const managedCodex = computed(() => isCodexStop.value && currentSession.value?.control_mode === 'managed')
// The composer can be disabled while a request is waiting. Its stop target
// is not a reliable way to decide whether the original card is still live.
const latestRootStart = computed(() => [...messages.value].reverse().find(m =>
  m.type === 'turn_status' && !m.agent_id && m.actor_scope !== 'subagent' &&
  ['running', 'interrupt_requested'].includes(m.turn_status)))
// Losing connectivity disables sending before the disconnect watcher fires.
const logicalTurn = computed<string>(() => {
  const latest = latestRootStart.value
  return latest?.turn_status === 'running' && !terminalByTurn.value.has(latest.turn_id) ? latest.turn_id || '' : ''
})
const targetTurn = computed(() => composerState.value.sendEnabled && managedCodex.value ? logicalTurn.value : '')
const stopRecord = ref<{request:string;target:string;outcome:string;hold:string;remaining:number;pending:boolean;generation:number}>()
watch([sessionId, draftOwner,currentHostId, accessDenied],()=>{
  stopRecord.value = undefined
  clearStopRequest()
},{flush:'sync'})
watch(personalDraftId, scope=>{
  if (!scope || stopRecord.value || !managedCodex.value) return
  const prior = readStopIntent(scope)
  if (!prior) return
  stopRecord.value = {...prior,generation:controlGeneration,pending:true,outcome:'session.stop_unknown',
    hold:'session.stop_hold_unknown',remaining:0}
  const terminal = messages.value.find(m=>m.type==='turn_status' && m.turn_id===prior.target && !m.agent_id &&
    ['completed','interrupted','failed'].includes(m.turn_status))
  if (terminal) stopResult('session.stop_'+terminal.turn_status)
})
watch([sessionId,receiptScope,accessDenied,cachePrivacyBlocked,personalTeamBinding],()=>{
  originalExecution.value=lastExecution.value=executionEvidence.value=undefined
  checkFailed.value=false
},{flush:'sync'})
const recoveryState = computed(() => {
  if (personalTeamBinding.value) return 'team'
  if (isReadOnlyObserverSession.value || currentSession.value?.archived_at || isUnmanagedReadOnlySession.value) return 'observer'
  if (checkFailed.value && !checkingControl.value) return 'retryCheck'
  if (!connected.value) return 'checking'
  if (!bindingFresh.value || !freshSessionIds.value.has(sessionId.value)) return 'verify'
  if (!confirmedHostOnline.value) return 'offline'
  if (!composerState.value.sendEnabled || !statusReady.value || !runtimeSnapshotReady.value || latestCursor.value === undefined) return 'verify'
  if (stopRecord.value?.pending || recoveredReceiptCounts.value.unknown || recoveredReceiptCounts.value.conflict) return 'unverified'
  if (managedCodex.value && !queueRecoveryVerified.value) return 'unverified'
  return executionStatus(originalExecution.value,executionEvidence.value,sessionId.value,metaRequestId,logicalTurn.value,status.value)
})
const checkingControl = ref(false)
let controlCheckTimer: number
function recheckControl() {
  if (checkingControl.value || connecting?.value || accessDenied.value) return
  checkingControl.value = true
  checkFailed.value=false
  clearTimeout(controlCheckTimer)
  controlCheckTimer = window.setTimeout(() => {
    checkingControl.value = false
    checkFailed.value=!connected.value || !bindingFresh.value || !freshSessionIds.value.has(sessionId.value)
  }, 5000)
  if (!connected.value) { void connect(); return }
  retryComposerConnection()
  if (!isLoading.value) {
    refreshLatestMessages()
    void recoverSendReceipts()
    void continuity.status()
    if (!personalTeamBinding.value && !isReadOnlyObserverSession.value) refreshQueue()
  }
}
onBeforeUnmount(() => clearTimeout(controlCheckTimer))
function checkStop() {
  if (!connected.value || accessDenied.value) return
  requestSessionMeta()
  refreshLatestMessages()
  refreshQueue()
}
function stopResult(key:string) {
  if (!stopRecord.value?.pending) return
  stopRecord.value.outcome = key
  stopRecord.value.pending = false
  storeStopIntent(personalDraftId.value)
  clearStopRequest()
}
function stopUnknown() {
  if (stopRecord.value?.pending) stopRecord.value.outcome = 'session.stop_unknown'
}
const stopPending = computed(() => !!stopRequestId.value || !!stopRecord.value?.pending)
const stopLabel = computed(() => stopPending.value ? t('session.stopping')
  : managedCodex.value && queueItems.value.length ? t('session.stop_and_pause')
  : t('session.stop_gen'))
const stopError = ref('')
let stopErrorTimer: ReturnType<typeof setTimeout> | null = null
let stopResetTimer: ReturnType<typeof setTimeout> | null = null
const canEndForSync = computed(() => route.query.syncEnd === '1' && isDaemonSession.value &&
  !isTerminalStatus.value && !isDisconnected.value && !isSubagent.value && !focusedSubAgentId.value &&
  !personalTeamBinding.value && !isReadOnlyObserverSession.value && !isPendingSession.value)
function endRemoteForSync() {
  if (canEndForSync.value && window.confirm(t('sync.endAsk') + '\n' + t('sync.endBody'))) {
    send({ type:'session_kill', session_id:sessionId.value })
  }
}
function clearStopRequest() {
  stopRequestId.value = ''
  stopEscalated.value = false
  if (stopResetTimer) clearTimeout(stopResetTimer)
  stopResetTimer = null
}
function stopUnconfirmed(key = 'session.stop_unavailable') {
  clearStopRequest()
  stopError.value = t(key)
  if (stopErrorTimer) clearTimeout(stopErrorTimer)
  stopErrorTimer = setTimeout(() => { stopError.value = '' }, 3500)
}
watch([composerTurnActive, isDisconnected], ([active, offline]) => {
  if (!active || offline) {
    if (stopRecord.value?.pending) return stopUnknown()
    clearStopRequest()
    stopError.value = ''
  }
})
function confirmForceStop() {
  if (isCodexStop.value || !stopEscalated.value || !composerTurnActive.value || stopPending.value ||
      !composerState.value.sendEnabled || !window.confirm(t('session.force_stop_confirm'))) return
  clearStopRequest()
  if (!send({type:'session_kill',session_id:sessionId.value,request_id:createClientId()}))
    stopUnconfirmed('session.stop_daemon_unreachable')
}
function interruptSession() {
  if (!composerState.value.sendEnabled || isDisconnected.value || stopPending.value) return
  stopError.value = ''
  if (managedCodex.value && (!targetTurn.value || !currentSession.value?.capabilities?.includes('targeted_interrupt_v1'))) {
    stopUnconfirmed('session.stop_no_target')
    checkStop()
    return
  }
  const requestId = createClientId()
  stopRequestId.value = requestId
  const target = targetTurn.value
  if (target) stopRecord.value = {request:requestId,target,outcome:'session.stopping',
    hold:'session.stop_hold_unknown',remaining:0,pending:true,generation:controlGeneration}
  if (target) storeStopIntent(personalDraftId.value,{request:requestId,target})
  if (stopResetTimer) clearTimeout(stopResetTimer)
  if (isCodexStop.value) {
    stopResetTimer = setTimeout(() => {
      if (stopRequestId.value === requestId) target ? stopUnknown() : stopUnconfirmed()
    }, 10000)
  } else {
    stopResetTimer = setTimeout(() => {
      if (stopRequestId.value !== requestId) return
      stopRequestId.value = ''
      stopEscalated.value = true
    }, 2500)
  }
  if (!send({ type: 'session_interrupt', session_id: sessionId.value, request_id: requestId,
    ...(target ? { expected_turn_id: target, interrupt_version:1,daemon_id:currentHostId.value } : {}) })) {
    if (target) { storeStopIntent(personalDraftId.value); stopRecord.value = undefined }
    stopUnconfirmed('session.stop_daemon_unreachable')
  }
}

// Tool-call timeout guard (B2): a tool_call that never receives a matching
// tool_result leaves its card spinning forever (e.g. the claude process died
// mid-tool, or the PTY disconnected). For each live tool_call (not replayed),
// arm a timeout; if no result arrives, mark the card as 'timeout' so it stops
// spinning. Cleared on result, session switch, and unmount.
const TOOL_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes
const toolTimeouts = new Map<string, ReturnType<typeof setTimeout>>()
// Out-of-order tool results: relay persists events with fire-and-forget
// inserts, so DB row id doesn't always match send order — a tool_result can
// land before its tool_call. On replay (ordered by id) the result then arrives
// first and finds no tool_call to attach to. Buffer orphan results here and
// apply them when the matching tool_call is created.
let pendingToolResults = new Map<string, { output: string | null; output_ref?: unknown; status: string; metadata: Record<string, unknown> }>()
let contentStreams = new ContentStreamAssembler()
let fileChangeReducer = createAgentFileChangeReducer()
function armToolTimeout(callId: string) {
  if (toolTimeouts.has(callId)) clearTimeout(toolTimeouts.get(callId)!)
  const timer = setTimeout(() => {
    toolTimeouts.delete(callId)
    const m = messages.value.find((x: any) => x.type === 'tool_call' && x.call_id === callId)
    if (m && (m as any).status === 'running') (m as any).status = 'timeout'
  }, TOOL_TIMEOUT_MS)
  toolTimeouts.set(callId, timer)
}
function clearToolTimeout(callId: string) {
  const t = toolTimeouts.get(callId)
  if (t) { clearTimeout(t); toolTimeouts.delete(callId) }
}
function clearAllToolTimeouts() {
  for (const t of toolTimeouts.values()) clearTimeout(t)
  toolTimeouts.clear()
}

function reconcileVisibleUnresolvedTools(sessionStatus: string) {
  reconcileUnresolvedTools(messages.value, sessionStatus)
  for (const childMessages of Object.values(subagentMessages.value)) {
    reconcileUnresolvedTools(childMessages, sessionStatus)
  }
}

// Local-command whitelist: handled entirely in the browser, never sent to the
// daemon PTY. NOT sourced from commandsCache — these builtins are filtered out
// of command_list by the agent's init event in daemon sessions, so relying on
// the cache would silently disable them. Hardcode the names instead.
const LOCAL_COMMANDS = POCKETCTL_LOCAL_COMMANDS.map(command => command.name)

// Send a tool-use approval decision back to the daemon. The ApprovalCard
// already flipped its local status optimistically; here we just dispatch the
// approval_response command, which the relay forwards to the owning daemon.
const interactionSubmitTimers = new Map<string, ReturnType<typeof setTimeout>>()
type InteractionCardType = 'approval_request' | 'question_request' | 'mcp_elicitation_request' | 'interactive_prompt'
const interactionResolutions = new Map<string, { type: InteractionCardType; resolution: Record<string, unknown>; metadata: Record<string, unknown> }>()

function uniqueBuckets(buckets: any[][]): any[][] {
  return [...new Set(buckets)]
}

function rootInteractionBuckets(rootTarget: any[]): any[][] {
  return uniqueBuckets([messages.value, rootTarget])
}

function childInteractionBuckets(subagentOverride?: Record<string, any[]>): any[][] {
  const buckets: any[][] = []
  for (const agentId of Object.keys(subagentMessages.value).sort()) buckets.push(subagentMessages.value[agentId])
  if (subagentOverride && subagentOverride !== subagentMessages.value) {
    for (const agentId of Object.keys(subagentOverride).sort()) buckets.push(subagentOverride[agentId])
  }
  return uniqueBuckets(buckets)
}

function findInteractionOwner(type: InteractionCardType, requestId: string, rootTarget: any[], subagentOverride?: Record<string, any[]>): any[] | undefined {
  const owns = (bucket: any[]) => bucket.some(message => message.type === type && message.request_id === requestId)
  return rootInteractionBuckets(rootTarget).find(owns) ?? childInteractionBuckets(subagentOverride).find(owns)
}

function removeInteractionRequest(bucket: any[], type: InteractionCardType, requestId: string): void {
  for (let index = bucket.length - 1; index >= 0; index--) {
    if (bucket[index].type === type && bucket[index].request_id === requestId) bucket.splice(index, 1)
  }
}

function claimInteractionRequestTarget(
  evt: any,
  type: InteractionCardType,
  requestId: string,
  rootTarget: any[],
  routedTarget: any[],
  subagentOverride?: Record<string, any[]>,
): any[] {
  const rootOwner = rootInteractionBuckets(rootTarget).find(bucket =>
    bucket.some(message => message.type === type && message.request_id === requestId))
  if (rootOwner) return rootOwner
  const children = childInteractionBuckets(subagentOverride)
  if (!(evt.agent_id || evt.agentId)) {
    let migratingRequest: any | undefined
    for (const bucket of children) {
      migratingRequest ??= bucket.find(message => message.type === type && message.request_id === requestId)
      removeInteractionRequest(bucket, type, requestId)
    }
    if (migratingRequest && !rootTarget.some(message => message.type === type && message.request_id === requestId)) {
      rootTarget.push(migratingRequest)
    }
    return rootTarget
  }
  return children.find(bucket => bucket.some(message => message.type === type && message.request_id === requestId)) ?? routedTarget
}

function recordInteractionResolution(
  type: InteractionCardType,
  requestId: string,
  resolution: Record<string, unknown>,
  evt: any,
  rootTarget: any[],
  subagentOverride?: Record<string, any[]>,
): void {
  const prior = interactionResolutions.get(requestId)
  const owner = findInteractionOwner(type, requestId, rootTarget, subagentOverride)
  const request = owner?.find(message => message.type === type && message.request_id === requestId)
  if (type === 'mcp_elicitation_request') {
    resolution = mergeMcpResolution(request ?? (prior?.type === type ? prior.resolution : undefined), resolution)
  }
  const entry = {
    type, resolution,
    metadata: { ...(prior?.metadata ?? {}), ...eventWithTurnMetadata(evt) },
  }
  if (!owner) {
    interactionResolutions.set(requestId, entry)
    return
  }
  if (request) preserveTurnMetadataRecord(request, entry.metadata)
  resolveInteractionRequest(owner, type, requestId, resolution)
  interactionResolutions.delete(requestId)
  clearInteractionSubmitting(requestId)
}

function consumeInteractionResolution(type: InteractionCardType, requestId: string, request: any, owner: any[]): void {
  const known = interactionResolutions.get(requestId)
  if (known?.type !== type) return
  preserveTurnMetadataRecord(request, known.metadata)
  resolveInteractionRequest(owner, type, requestId, known.resolution)
  interactionResolutions.delete(requestId)
}

function interactionResultResolution(evt: any): { type: InteractionCardType; resolution: Record<string, unknown> } | null {
  if (evt.operation === 'interactive_response' && evt.status === 'submitted') {
    return { type: 'interactive_prompt', resolution: { selectedChoice: evt.choice, reason: 'submitted', resultUnknown: false } }
  }
  let type: InteractionCardType
  if (evt.operation === 'approval_response') type = 'approval_request'
  else if (evt.operation === 'question_response' || evt.operation === 'question_reject') type = 'question_request'
  else if (evt.operation === 'mcp_elicitation_response') type = 'mcp_elicitation_request'
  else return null
  const isClaudeNeutralResult = type === 'approval_request' && (evt.status === 'submitted' || evt.status === 'result_unknown')
  if (evt.status !== 'resolved_elsewhere' && !isClaudeNeutralResult) return null
  const reason = evt.status === 'resolved_elsewhere'
    ? 'resolved_elsewhere'
    : (evt.reason || (evt.status === 'submitted' ? 'claude_result_unconfirmed' : 'result_unknown'))
  return {
    type,
    resolution: {
      reason,
      ...(isClaudeNeutralResult ? { action: evt.status, resultUnknown: evt.status === 'result_unknown' } : {}),
    },
  }
}
function markInteractionSubmitting(msg: any, operation: string): boolean {
  if (blockedTurn(msg) || interactionCardsDisabled.value || personalTeamBinding.value || accessDenied.value || focusedSubAgentId.value) return false
  const readiness = resolveInteractionReadiness({
    connectivity: interactionConnectivity.value,
    requestStatus: msg.status,
    submitting: !!msg.submitting,
    resultUnknown: !!msg.resultUnknown,
    resolvedElsewhere: msg.reason === 'resolved_elsewhere',
  })
  if (!msg.request_id || !readiness.canInteract) return false
  msg.submitting = true
  msg.resultUnknown = false
  msg.error = ''
  const prior = interactionSubmitTimers.get(msg.request_id)
  if (prior) clearTimeout(prior)
  interactionSubmitTimers.set(msg.request_id, setTimeout(() => {
    msg.submitting = false
    msg.resultUnknown = true
    msg.error = `${operation}: ${t('interaction.unknown')}`
    interactionSubmitTimers.delete(msg.request_id)
  }, 15000))
  return true
}

function clearInteractionSubmitting(requestId: string) {
  const timer = interactionSubmitTimers.get(requestId)
  if (timer) clearTimeout(timer)
  interactionSubmitTimers.delete(requestId)
  for (const bucket of uniqueBuckets([messages.value, ...Object.values(subagentMessages.value)])) {
    const card = bucket.find((message: any) => message.request_id === requestId)
    if (card) {
      card.submitting = false
      card.resultUnknown = false
    }
  }
}

function resyncInteractionState() {
  loadHistory()
}

function originalRequest(msg: any) {
  if (!managedCodex.value) return {}
  return {
    daemon_id: currentHostId.value,
    ...(msg.turn_id && { request_turn_id: msg.turn_id }),
    ...(msg.reading_event_id && { request_event_key: msg.reading_event_id }),
  }
}
function onApprovalRespond(msg: any, action: 'once' | 'always' | 'reject' | 'cancel') {
  if (!msg.request_id) return
  const supportsActions = interactionCapabilities.value.includes('permission_actions') || (Array.isArray(msg.availableDecisions) && msg.availableDecisions.length > 0)
  const trustedPolicy = currentSessionCapabilities.value.includes('trusted_action_policy_v1')
  if (!trustedApprovalActions(msg, supportsActions, trustedPolicy).includes(action)) return
  if (!markInteractionSubmitting(msg, 'Approval')) return
  msg.interaction_attempt_id = createClientId()
  const sent = send({
    type: 'approval_response', ...originalRequest(msg),
    interaction_attempt_id: msg.interaction_attempt_id,
    session_id: sessionId.value,
    request_id: msg.request_id,
    ...(supportsActions ? { action } : { approved: action !== 'reject' && action !== 'cancel' }),
  })
  if (!sent) {
    clearInteractionSubmitting(msg.request_id)
    msg.submitting = false
    msg.error = 'Approval failed'
  }
}

function onQuestionSubmit(msg: any, answers: string[][]) {
  if (!markInteractionSubmitting(msg, 'Question response')) return
  msg.interaction_attempt_id = createClientId()
  const sent = send({ type: 'question_response', ...originalRequest(msg), session_id: sessionId.value, interaction_attempt_id:msg.interaction_attempt_id, request_id: msg.request_id, answers })
  if (!sent) {
    clearInteractionSubmitting(msg.request_id)
    msg.submitting = false
    msg.error = 'Question response failed'
  }
}

function onQuestionReject(msg: any) {
  if (!markInteractionSubmitting(msg, 'Question rejection')) return
  msg.interaction_attempt_id = createClientId()
  const sent = send({ type: 'question_reject', ...originalRequest(msg), session_id: sessionId.value, interaction_attempt_id:msg.interaction_attempt_id, request_id: msg.request_id })
  if (!sent) {
    clearInteractionSubmitting(msg.request_id)
    msg.submitting = false
    msg.error = 'Question rejection failed'
  }
}

const computerUseSession = computed(() => currentSessionAgent.value === 'codex'
  && currentSession.value?.control_mode === 'managed' && !focusedSubAgentId.value && !personalTeamBinding.value)
const computerUseWritable = computed(() => computerUseSession.value && !interactionCardsDisabled.value
  && canInput.value && isComposerVisible.value && interactionConnectivity.value === 'ready')
const computerUseBusy = computed(() => !!messageInput.value || composerTurnActive.value || awaitingStart.value)
const cuDiagnostics = useComputerUseDiagnostics({
  session: () => sessionId.value,
  scope: () => JSON.stringify([user.value?.id, currentHostId.value, sessionId.value,
    currentSession.value?.codex_home_id, computerUseSession.value]),
  connected: () => connected.value && !isDisconnected.value,
  writable: () => computerUseWritable.value,
  idle: () => !computerUseBusy.value && computerUseSummary(messages.value).canCheck,
  send, open: id => { toolbarOverflowOpen.value = false; void router.push('/session/' + encodeURIComponent(id)) },
})
function prepareComputerUseDraft(desktop: boolean) {
  const state = computerUseSummary(messages.value)
  if (!computerUseWritable.value || computerUseBusy.value || cuDiagnostics.state.pending || !state.canCheck
      || desktop !== (state.canContinue && !cuDiagnostics.state.desktopBlocked)) return
  toolbarOverflowOpen.value = false
  messageInput.value = t(desktop ? 'cu.draft' : 'cu.checkDraft')
  nextTick(() => inputEl.value?.focus())
}

function onMcpElicitationRespond(msg: any, action: 'accept_session' | 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>) {
  if (msg.mcpServer === 'cua_repl' && !computerUseWritable.value) return
  if (!markInteractionSubmitting(msg, 'MCP elicitation')) return
  const sent = send({
    type: 'mcp_elicitation_response', session_id: sessionId.value, request_id: msg.request_id,
    elicitation_action: action, ...(content === undefined ? {} : { elicitation_content: content }),
  })
  if (!sent) {
    clearInteractionSubmitting(msg.request_id)
    msg.submitting = false
    msg.error = 'MCP elicitation response failed'
  }
}

function onChoiceRespond(msg: any, choice: string) {
  if (!markInteractionSubmitting(msg, 'Interactive response')) return
  const sent = send({
    type: 'interactive_response',
    session_id: sessionId.value,
    request_id: msg.request_id,
    choice,
  })
  if (!sent) {
    clearInteractionSubmitting(msg.request_id)
    msg.error = 'Interactive response failed'
  }
}

const queueEnabled = computed(() => isComposerVisible.value && !personalTeamBinding.value && !focusedSubAgentId.value
  && !isSubagent.value && !isReadOnlyObserverSession.value && !archivedView.value
  && ['claude-code', 'codex', 'opencode', 'dsh'].includes(currentSessionAgent.value)
  && currentSessionCapabilities.value.includes('message_queue_v1'))
const { lookupSupported, unresolved:missingQueue, visible: queueItems, blocked: queueBlocked, ready: queueReady, recoveryVerified: queueRecoveryVerified, canResume: queueCanResume,
  canSteer: queueCanSteer, error: queueError, pending: queuePending, receive: receiveQueue,
  submit: submitQueue, move: moveQueuedItem, refresh: refreshQueue, observeStopVersion } = useSessionMessageQueue(
  sessionId, receiptScope, queueEnabled,
  computed(() => composerState.value.sendEnabled), messageInput, send, {
    pending:pendingDrafts,settle:settleDraft,host:()=>currentHostId.value,
    target:()=>supportsSteer.value ? targetTurn.value : '',
    dispatch(request) {
      if (receiptScope.value) {
        rememberReceipt(receiptScope.value,sessionId.value,request)
        void recoverSendReceipts()
      }
    },
  })
watch([queueBlocked,queueReady,queueItems],()=>{
  const record = stopRecord.value
  if (!record || !queueReady.value) return
  if (queueBlocked.value === 'stopped') {
    record.hold = 'session.stop_held'
    record.remaining = queueItems.value.length
  } else if (!queueBlocked.value && record.hold === 'session.stop_held') record.hold = ''
})
const queueWorking = computed(() => queueEnabled.value && (composerTurnActive.value || awaitingStart.value))
const queueDraft = computed(() => queueWorking.value && !!messageInput.value.trim() && !messageInput.value.trimStart().startsWith('/'))
const steerAdvertised = computed(() => queueEnabled.value && currentSessionAgent.value === 'codex'
  && currentSession.value?.control_mode === 'managed' && ['running', 'busy'].includes(status.value)
  && currentSessionCapabilities.value.includes('message_steer_v1'))
const supportsSteer = computed(() => steerAdvertised.value && lookupSupported.value && !!targetTurn.value
  && currentSession.value?.capabilities?.includes('input_receipt_v2'))
const canSteerNow = computed(() => supportsSteer.value && queueCanSteer.value && !draftBusy.value)
const queueLabel = computed(() => queueDraft.value ? 'session.queue.add' : isMobile.value ? 'session.send_mobile' : 'session.send_enter')

function checkSteer() {
  if (!connected.value || !composerState.value.sendEnabled) return
  send({type:'list_sessions'})
  checkStop()
}
function submitFollowup(immediate = false, skip = false) {
  if (!queueDraft.value || isPendingSession.value || skillMentionComposing.value) return
  if (immediate && (!canSteerNow.value || resolveDraftSkillMention() !== undefined)) return
  if (!queueReady.value || draftBusy.value || requiredSkill.value || (draftStatus.value==='sensitive' && !skip)) return
  const kind = immediate ? 'steer' : 'enqueue'
  const content = messageInput.value, request = createClientId(), item = createClientId()
  const turn = immediate ? targetTurn.value : undefined
  const connection = controlGeneration
  const dispatch = () => connection === controlGeneration && !!queueWorking.value &&
    submitQueue(kind,{content,item_id:item,expected_turn_id:turn},request)
  if (personalDraftId.value) {
    if (skip && !window.confirm(t('session.send_page_only'))) return
    void freezeDraft({kind,request,item,turn},dispatch,skip)
  } else if (dispatch()) messageInput.value = ''
}

function sendMessage(skipSave=false) {
  if (draftBusy.value || (draftStatus.value==='sensitive' && !skipSave)) return
  if (isReadOnlyObserverSession.value || skillMentionComposing.value) return
  const text = messageInput.value.trim()
  if (!text || !composerState.value.sendEnabled) return
  if (isPendingSession.value) return // D3: pending-id 窗口期不发命令（--resume pending-xxx 必失败）
  // Managed OpenCode can apply its next-prompt model remotely. Keep /model
  // without an argument as the local status query below.
  if (isManagedOpenCode.value && /^\/model\s+\S/.test(text)) {
    const model = text.replace(/^\/model\s+/, '').trim()
    const requestId = crypto.randomUUID()
    if (!send({ type: 'set_session_model', session_id: sessionId.value, request_id: requestId, model })) {
      showSendFailure()
      return
    }
    messages.value.push({ id: nextId('u'), type: 'user_text', role: 'user', content: text })
    messageInput.value = ''
    nextTick(scrollToBottom)
    return
  }
  // Local command interception: /cost /status /help /model are answered from
  // in-memory/relay data rather than the claude PTY (where they're unavailable).
  if (invocationEnabled.value && text.startsWith('/') && (invocationSelection.value?.id || !['help','cost'].includes(text.slice(1).split(/\s/)[0]))) {invokeDraft(text,invocationSelection.value?.id,skipSave);return}
  if (text.startsWith('/')) {
    const cmdName = text.slice(1).split(/\s/)[0]
    if (LOCAL_COMMANDS.includes(cmdName)) {
      messageInput.value = ''
      handleLocalCommand(cmdName, text)
      return
    }
  }
  let skill: SkillMentionItem | undefined
  if (!text.startsWith('/')) {
    const resolved = resolveDraftSkillMention()
    if (resolved === false) return
    skill = resolved
  }
  if (requiredSkill.value && skill?.id !== requiredSkill.value) {
    skillMentionError.value = t('session.skill_mention_refresh_needed')
    requestInvocations()
    return
  }
  if (queuePending.value?.content) return
  if (queueDraft.value && !skill) {
    submitFollowup(false,skipSave)
    return
  }
  if (personalDraftId.value) {
    const request = createClientId(), raw = messageInput.value, connection = controlGeneration
    const host = currentHostId.value
    const active = composerTurnActive.value
    if (skipSave && !rememberReceipt(receiptScope.value,sessionId.value,request) && !window.confirm(t('session.send_page_only'))) return
    void freezeDraft({kind:'input',request}, () => connection === controlGeneration &&
      host === currentHostId.value && active === composerTurnActive.value &&
      (!skill || (skillMentionReady.value && !!skillMentionCatalog.value?.some(s=>s.id===skill.id && !s.unavailable))) &&
      sendPromptText(skill ? raw : text, skill?.id, undefined, skill,request),skipSave)
    return
  }
  if (sendPromptText(skill ? messageInput.value : text, skill?.id, undefined, skill)) {
    messageInput.value = ''
    skillMentionSelection.value = null
  }
}

function sendPromptText(text: string, invocationID?: string, retryOfTurnID?: string, skillMention?: SkillMentionItem, frozenID?:string): boolean {
  if (!composerState.value.sendEnabled) return false
  if (isTerminalStatus.value && reachedSyncLimit('concurrent_sessions')) {syncBlocked.value=true;return false}
  syncBlocked.value=false
  if (invocationID?.startsWith('command:')) {
    const msgId=crypto.randomUUID()
    const sent=sendUserMessage({session_id:sessionId.value,daemon_id:currentHostId.value,content:text,msg_id:msgId,request_id:msgId,invocation_id:invocationID})
    if(!sent){invocationError.value='连接不可用，草稿已保留';return false}
    nativeCommandMessages.set(msgId,{draft:text,revision:editorRevision.value,timer:setTimeout(()=>finishNativeCommand(msgId,'尚未收到执行回执，请确认状态后重试'),22000)})
    return true
  }

  if (isReadOnlyObserverSession.value) return false
  // C (web-post-send-feedback): optimistic echo — push user bubble immediately.
  // processEvent reconciles the authoritative echo with this local bubble,
  // including when lifecycle rows arrive before an uncorrelated Claude echo.
  const bubbleId = nextId('u')
  // Transport identity must survive component/session counter reuse. Relay
  // admissions are keyed by this value across every session owned by a user.
  const msgId = frozenID || createClientId()
  messages.value.push({
    id: bubbleId,
    type: 'user_text',
    role: 'user',
    content: text,
    __msg_id: msgId,
    __daemon_id: currentHostId.value,
    ...(currentSessionCapabilities.value.includes('input_receipt_v2') ? { __request_id: msgId } : {}),
    ...(retryOfTurnID ? { retry_of_turn_id: retryOfTurnID } : {}),
    ...(skillMention ? { __skill_mention: skillMention } : {}),
    __expects_receipt: supportsMessageAcceptanceReceipt.value,
    deliveryStatus: 'pending',
  })
  localSends.set(msgId, { session: sessionId.value, message: messages.value.at(-1)! })
  if (receiptScope.value && !returnTeamID.value && !returnTeamSessionID.value) rememberReceipt(receiptScope.value, sessionId.value, msgId)
  nextTick(scrollToBottom)
  const sent = sendUserMessage({ session_id: sessionId.value, content: text, msg_id: msgId, request_id: msgId, daemon_id:currentHostId.value, input_mode: retryOfTurnID || skillMention ? 'new_turn' : 'auto', ...(retryOfTurnID ? {retry_of_turn_id: retryOfTurnID} : {}), ...(invocationID?{invocation_id:invocationID}:{}) })
  if (!sent) {
    rollbackOptimistic(msgId)  // Transport refused synchronously; the composer keeps its draft
    return false
  }
  startTurnTimer()  // begin whole-turn timing, including approval/question waits
  awaitingStart.value = true  // A: show turn-bar until first running/agent_text
  armAckTimeout(msgId)
  return true
}

function clearAckTimeout(msgId: string) {
  const timer = pendingAckTimers.get(msgId)
  if (timer) clearTimeout(timer)
  pendingAckTimers.delete(msgId)
}

function showSendFailure(key = '') {
  awaitingStart.value = false
  sendFailureKey.value = key
  sendError.value = true
  setTimeout(() => { sendError.value = false; sendFailureKey.value = '' }, 3000)
}

function userMessageFailureKey(reason: string) {
  if (reason === 'session_identity_unavailable') return 'session.recovery_failed'
  if (reason === 'collaboration_session_requires_team_dispatch') return 'session.team_dispatch_required'
  if (reason === 'observer_read_only') return 'session.control_restricted'
  if (reason === 'queue_hold_failed') return 'session.retry_queue_failed'
  if (reason === 'execution_failed') return 'session.prompt_execution_failed'
  return ''
}
function restoreInterruptPendingDraft() {
  if (!interruptPendingDraft.value || interruptPendingHost.value !== currentHostId.value) return
  if (!composerState.value.sendEnabled || isPendingSession.value) return
  const retryText = interruptPendingDraft.value
  if (sendPromptText(retryText)) interruptPendingDraft.value = ''
}

function rollbackOptimistic(msgId?: string) {
  if (msgId) { clearAckTimeout(msgId); localSends.delete(msgId); forgetStoredReceipt(msgId) }
  const idx = msgId ? messages.value.findIndex((m: any) => m.__msg_id === msgId) : -1
  if (idx >= 0) messages.value.splice(idx, 1)
  showSendFailure()
}

function markSendUnconfirmed(msgId: string) {
  clearAckTimeout(msgId)
  const local = localSends.get(msgId)
  if (!local || !['pending', 'registered', 'forwarded'].includes(local.message.deliveryStatus)) return
  local.message.deliveryStatus = 'unknown'
  if (local.session === sessionId.value) awaitingStart.value = false
}

function armAckTimeout(msgId: string) {
  clearAckTimeout(msgId)
  pendingAckTimers.set(msgId, setTimeout(() => {
    markSendUnconfirmed(msgId)
    if (localSends.get(msgId)?.session === sessionId.value) void recoverSendReceipts()
  }, 15_000))
}

function localSendForEvent(event: any) {
  const { msgId, requestId } = eventCorrelation(event)
  const local = localSends.get(msgId || requestId)
    ?? (requestId && !msgId ? [...localSends.values()].find(item => messageCorrelation(item.message).requestId === requestId) : undefined)
  if (!local || (event.session_id && event.session_id !== local.session)
    || correlationsConflict({ msgId, requestId }, messageCorrelation(local.message))) return
  return local
}

function acceptLocalSend(message: any) {
  if (!message.__msg_id || message.deliveryStatus === 'failed') return
  clearAckTimeout(message.__msg_id)
  localSends.delete(message.__msg_id)
  forgetStoredReceipt(message.__msg_id)
  settleDraft(message.__msg_id,'accepted')
  message.deliveryStatus = 'accepted'
  message.deliveryReason = ''
}

function rejectLocalSend(local: LocalSend, reason: string, showFeedback: boolean, detail?: string) {
  const message = local.message
  if (message.deliveryStatus === 'accepted' || message.deliveryStatus === 'failed') return
  clearAckTimeout(message.__msg_id)
  forgetStoredReceipt(message.__msg_id)
  settleDraft(message.__msg_id,'failed',reason)
  message.deliveryStatus = 'failed'
  message.deliveryReason = reason
  if (message.__skill_mention) {
    if (reason === 'skill_mention_unavailable') {
      message.deliveryDetail = t('session.skill_mention_refresh_needed')
      if (local.session === sessionId.value && skillMentionCatalog.value) {
        skillMentionCatalog.value = skillMentionCatalog.value.map(item => item.id === message.__skill_mention.id
          ? { ...item, unavailable: message.deliveryDetail }
          : item)
      }
    } else if (typeof detail === 'string' && detail) message.deliveryDetail = detail
    else if (reason === 'concurrent_session_quota_exceeded') message.deliveryDetail = t('quota.session_reached_title')
    else if (reason === 'session_busy' || reason === 'turn_interrupt_pending') message.deliveryDetail = t('session.skill_mention_wait_for_idle')
  }
  if (showFeedback && local.session === sessionId.value) {
    if (reason === 'collaboration_session_requires_team_dispatch') handleTeamBindingRejection()
    restoreRejectedSkillMention(message)
    if (reason==='concurrent_session_quota_exceeded') {
      syncBlocked.value=true
      if (!messageInput.value.trim()) messageInput.value=message.content
      return
    }
    showSendFailure(reason === 'session_busy' && message.__skill_mention ? 'session.session_busy' : userMessageFailureKey(reason))
  }
}

function restoreRejectedSkillMention(message: any, focus = false) {
  if (!message.__skill_mention || message.__draft_restored || messageInput.value.trim() || !isComposerVisible.value) return
  messageInput.value = message.content
  skillMentionSelection.value = message.__skill_mention
  requiredSkill.value = message.__skill_mention.id
  if (message.deliveryReason === 'skill_mention_unavailable') {
    skillMentionRefreshNeeded.value = true
    skillMentionError.value = t('session.skill_mention_refresh_needed')
  }
  message.__draft_restored = true
  if (focus) nextTick(() => inputEl.value?.focus())
}

const receiptEvidence = new Map<string,Delivery>()
function applySendReceipt(event: any, historical = false) {
  if (event.agent_id || event.actor_scope === 'subagent' || event.is_subagent || (event.daemon_id && event.daemon_id !== currentHostId.value) || !['accepted', 'rejected','unknown'].includes(event.status)) return
  const local = localSendForEvent(event)
  const { msgId,requestId } = eventCorrelation(event)
  if (!local && event.session_id === sessionId.value && !focusedSubAgentId.value && !accessDenied.value) {
    const canonical = findMessageByCorrelation({msgId,requestId})
    if (canonical?.type === 'user_text' && !localSends.has(canonical.__msg_id)) {
      canonical.deliveryStatus = mergeReceipt(canonical.deliveryStatus,event)
      if (event.turn_id && canonical.deliveryStatus === 'accepted') canonical.turn_id = event.turn_id
    }
  }
  if (!local && (localSends.has(msgId) || localSends.has(requestId) || (msgId && requestId && msgId !== requestId))) return
  const id = local?.message.__msg_id || msgId || requestId
  if (!id || (!local && (event.session_id !== sessionId.value || focusedSubAgentId.value || !receiptScope.value ||
    (!pendingReceiptIds(receiptScope.value,sessionId.value).includes(id) && !receiptEvidence.has(id) && !pendingDrafts.value.some(item=>item.request===id))))) return
  let state = mergeReceipt(receiptEvidence.get(id) || local?.message.deliveryStatus,event)
  if (state === 'accepted' && event.turn_id && local?.message.deliveryStatus === 'accepted' &&
    local.message.turn_id && local.message.turn_id !== event.turn_id) state = 'conflict'
  receiptEvidence.set(id,state)
  clearAckTimeout(id)
  if (state==='accepted'||state==='failed') {
    if (state === 'accepted' || !local) settleDraft(id,state,event.reason)
    forgetStoredReceipt(id)
  } else if (receiptScope.value && event.session_id === sessionId.value) rememberReceipt(receiptScope.value,sessionId.value,id)
  if (!local) {
    recoveredReceipts.value[id] = state==='failed' ? 'rejected' : state==='accepted' || state==='conflict' ? state : 'unknown'
    return
  }
  const message = local.message
  if (state !== 'failed') {
    message.deliveryStatus = state
    if (event.turn_id && state === 'accepted') message.turn_id = event.turn_id
    if (state !== 'accepted' && local.session === sessionId.value) awaitingStart.value = false
    return
  }
  if (message.deliveryStatus === 'failed') return
  if (!message.__skill_mention && !historical && local.session === sessionId.value && !focusedSubAgentId.value && event.retryable === true
    && ['turn_interrupt_pending', 'session_busy'].includes(event.reason)) {
    settleDraft(id,state,event.reason)
    if (messageInput.value.trim()) {
      interruptPendingHost.value = message.__daemon_id
      interruptPendingDraft.value = message.content
    }
    else messageInput.value = message.content
    localSends.delete(message.__msg_id)
    forgetStoredReceipt(message.__msg_id)
    clearAckTimeout(message.__msg_id)
    messages.value = messages.value.filter(row => row !== message)
    showSendFailure(event.reason === 'session_busy' ? 'session.session_busy' : '')
    return
  }
  rejectLocalSend(local, event.reason || '', !historical, event.error)
}

// handleLocalCommand renders the user bubble + result locally (no daemon round
// trip, so no user_text is relayed back — we construct both here).
function handleLocalCommand(cmdName: string, text: string) {
  messages.value.push({ id: nextId('u'), type: 'user_text', role: 'user', content: text })
  const result = buildLocalCommandResult(cmdName, text)
  if (result) {
    messages.value.push(result)
    // Persist the locally-generated user msg + receipt so they survive refresh and
    // sync to other devices. Relay stores them as events and broadcasts to OTHER
    // clients (origin keeps its local copy — no echo back, to avoid duplicates).
    send({
      type: 'local_command_log',
      session_id: sessionId.value,
      user_text: text,
      command: result.command,
      receipt_status: result.receiptStatus,
      message: result.message,
    })
  }
  nextTick(scrollToBottom)
}

// buildLocalCommandResult returns a command_receipt message for the given local
// command, or null when the command opens a modal instead (/help).
function buildLocalCommandResult(cmdName: string, text: string): any | null {
  if (cmdName === 'help') {
    showHelpModal.value = true
    return null
  }
  if (cmdName === 'cost') {
    return {
      id: nextId('r'), type: 'command_receipt',
      command: '/cost', receiptStatus: 'success', message: buildCostMessage(),
    }
  }
  if (cmdName === 'status') {
    return {
      id: nextId('r'), type: 'command_receipt',
      command: '/status', receiptStatus: 'success', message: buildStatusMessage(),
    }
  }
  if (cmdName === 'model') {
    const arg = text.slice(1).split(/\s/).slice(1).join(' ').trim()
    return {
      id: nextId('r'), type: 'command_receipt',
      command: '/model', receiptStatus: 'success', message: buildModelMessage(arg),
    }
  }
  return null
}

function sessionTokenUsageFallback(): any {
  const s = allSessions.value.find((x: any) => x.session_id === sessionId.value) as any
  if (!s) return null
  const input = s.tokInput || 0
  const output = s.tokOutput || 0
  const cacheRead = s.tokCacheRead || 0
  const cacheCreate = s.tokCacheCreate || 0
  if (input + output + cacheRead + cacheCreate <= 0) return null
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_create_tokens: cacheCreate,
  }
}

// buildCostMessage summarizes token usage accumulated in this session. Prefer
// event-level usage, falling back to persisted session totals for older Codex
// events that were parsed before usage extraction existed.
function buildCostMessage(): string {
  const usage = effectiveUsage() || sessionTokenUsageFallback()
  if (!usage) return '当前会话暂无 token 用量记录'
  const input = usage.input_tokens || 0
  const output = usage.output_tokens || 0
  const cacheRead = usage.cache_read_tokens || 0
  const cacheCreate = usage.cache_create_tokens || 0
  const total = input + output + cacheRead + cacheCreate
  const fmt = (n: number) => n > 1000 ? (n / 1000).toFixed(1) + 'K' : String(n)
  return `累计 ${fmt(total)} tokens（输入 ${fmt(input)} · 输出 ${fmt(output)} · 缓存 ${fmt(cacheRead + cacheCreate)}）`
}

// buildStatusMessage reports daemon online state + agent version, derived from
// the current session's host. Account/login status is intentionally out of scope
// (claude CLI does not expose it to pocketctl) — point users to the terminal.
function buildStatusMessage(): string {
  const s = allSessions.value.find((x: any) => x.session_id === sessionId.value) as any
  if (!s) return '当前会话状态未知'
  const online = s.daemon_online ? t('team.online') : t('team.availability.offline')
  const parts = [`主机 ${online}`]
  if (s.daemon_version) parts.push(`daemon v${s.daemon_version}`)
  const agentVer = s.agent_version || s.agentVersion
  const agentLabel = agentDisplayName(normalizedAgentType(s))
  if (agentVer) parts.push(`${agentLabel} v${agentVer}`)
  parts.push('账户登录状态请在终端运行 pocketctl status 查看')
  return parts.join(' · ')
}

// buildModelMessage shows the active model. Terminal /model switches are now
// reflected live (detected from the next assistant message's model field), so
// no restart is required.
function buildModelMessage(arg: string): string {
  if (arg) {
    return `请在终端使用 /model 切换模型，切换后将在下一条回复生效并自动同步到此处。`
  }
  return currentModel.value
    ? `当前模型：${currentModel.value}`
    : '当前会话未上报模型信息'
}

// Slash command autocompletion
const filteredCommands = computed(() => searchInvocations(availableCommands.value.filter(c=>!invocationEnabled.value || invocationFilter.value==='all' || c.kind===invocationFilter.value),messageInput.value))
const availableCommands = computed(() => invocationEnabled.value ? [...commandsCache.value,...mergeLocalCommands([]).filter(c=>!commandsCache.value.some(n=>n.name===c.name))] : mergeLocalCommands(commandsCache.value))
const showPopover = computed(() => !popoverDismissed.value && (filteredCommands.value.length > 0 || (invocationEnabled.value && messageInput.value.startsWith('/'))))

const skillCaret = ref<number | null>(null)
const skillMentionDismissed = ref(false)
const skillMentionIndex = ref(-1)
const skillCatalogNames = computed(() => [...new Set(skillMentionCatalog.value?.map(item => item.name))])
const skillMentionReady = computed(() => skillMentionCatalogConfirmed.value && !catalogHint.value
  && currentSessionAgent.value === 'codex' && currentSession.value?.control_mode === 'managed'
  && !personalTeamBinding.value && !isSubagent.value && !focusedSubAgentId.value
  && composerState.value.sendEnabled && !composerTurnActive.value && !awaitingStart.value)
const skillMentionToken = computed(() => {
  if (!skillMentionReady.value || !isInputFocused.value || skillMentionComposing.value
    || skillCaret.value === null || messageInput.value.trimStart().startsWith('/')) return null
  return skillMentionAtCaret(messageInput.value, skillCaret.value, skillCatalogNames.value)
})
const filteredSkillMentions = computed(() => skillMentionToken.value
  ? searchInvocationItems(skillMentionCatalog.value ?? [], skillMentionToken.value.query) : [])
const enabledSkillMentionIndexes = computed(() => filteredSkillMentions.value.flatMap((item, index) =>
  item.id.startsWith('skill:') && !item.unavailable ? [index] : []))
const showSkillMentionPopover = computed(() => !!skillMentionToken.value && !skillMentionDismissed.value)

watch(enabledSkillMentionIndexes, indexes => { skillMentionIndex.value = indexes[0] ?? -1 })
watch(messageInput, draft => {
  if (skillMentionSelection.value && !matchDraftSkills(draft).has(skillMentionSelection.value.name)) {
    skillMentionSelection.value = null
    requiredSkill.value = ''
  }
  if (!matchDraftSkills(draft).size) requiredSkill.value = ''
  if (!skillMentionSelection.value) skillMentionRefreshNeeded.value = false
  if (!skillMentionRefreshNeeded.value) skillMentionError.value = ''
  skillMentionDismissed.value = false
}, { flush: 'sync' })

function updateSkillCaret() {
  const element = inputEl.value
  const caret = element && element.selectionStart === element.selectionEnd ? element.selectionStart : null
  if (caret === skillCaret.value) return
  skillCaret.value = caret
  skillMentionDismissed.value = false
}

function resetSkillCaret() {
  skillCaret.value = null
  skillMentionComposing.value = false
  skillMentionDismissed.value = false
}

function finishSkillComposition() {
  skillMentionComposing.value = false
  updateSkillCaret()
}

function hoverSkillMention(index: number) {
  if (enabledSkillMentionIndexes.value.includes(index)) skillMentionIndex.value = index
}

function applySkillMention(item: CommandItem) {
  const element = inputEl.value
  const token = skillMentionToken.value
  const selected = filteredSkillMentions.value.find(option => option.id === item.id)
  if (!element || !token || !selected?.id.startsWith('skill:') || selected.unavailable) return
  const draft = messageInput.value
  const mention = '$' + selected.name + (token.end === draft.length ? ' ' : '')
  const replacement = draft.slice(0, token.start) + mention + draft.slice(token.end)
  requiredSkill.value = selected.id
  skillMentionSelection.value = selected
  messageInput.value = replacement
  skillMentionRefreshNeeded.value = false
  skillMentionError.value = ''
  skillMentionDismissed.value = true
  nextTick(() => {
    if (inputEl.value !== element || messageInput.value !== replacement) return
    element.focus()
    const caret = token.start + mention.length
    element.setSelectionRange(caret, caret)
    updateSkillCaret()
    skillMentionDismissed.value = true
  })
}

function resolveDraftSkillMention(): SkillMentionItem | false | undefined {
  if (skillMentionRefreshNeeded.value) return false
  const selected = skillMentionSelection.value
  if (!selected && skillMentionCatalog.value === null) return
  const catalog = skillMentionCatalog.value ?? []
  const draftNames = matchDraftSkills(messageInput.value)
  const byName = new Map<string, SkillMentionItem[]>()
  for (const item of catalog) {
    if (!draftNames.has(item.name)) continue
    const options = byName.get(item.name) ?? []
    options.push(item)
    byName.set(item.name, options)
  }
  if (selected && draftNames.has(selected.name) && !byName.has(selected.name)) byName.set(selected.name, [])
  if (!byName.size) return

  let error = ''
  if (!skillMentionReady.value) {
    error = skillMentionCatalog.value === null ? 'session.skill_mention_unavailable' : 'session.skill_mention_wait_for_idle'
  } else if (byName.size > 1) {
    error = 'session.skill_mention_multiple'
  } else {
    const [name, options] = byName.entries().next().value!
    if (selected?.name !== name && options.length > 1) {
      error = 'session.skill_mention_choose_source'
    } else {
      const match = selected?.name === name ? options.find(item => item.id === selected.id) : options[0]
      if (match?.id.startsWith('skill:') && !match.unavailable) return match
      error = 'session.skill_mention_unavailable'
    }
  }
  skillMentionError.value = t(error)
  return false
}

function matchDraftSkills(draft: string) {
  const selectedName = skillMentionSelection.value?.name
  const names = selectedName && !skillCatalogNames.value.includes(selectedName)
    ? [...skillCatalogNames.value, selectedName] : skillCatalogNames.value
  return skillMentionNames(draft, names)
}

// Reset selection/dismissal whenever the input changes
watch(messageInput, () => {
  if(invocationSelection.value && messageInput.value.slice(1).split(/\s/)[0]!==invocationSelection.value.name)invocationSelection.value=null
  selectedIndex.value = 0
  popoverDismissed.value = false
  if (isMobile.value) nextTick(resizeMobileComposerTextarea)
})

watch(isMobile, (mobile) => {
  if (mobile) nextTick(resizeMobileComposerTextarea)
})

// The action label, locale and viewport can change independently of input
// and focus. Remeasure wraps on width changes only, avoiding a height loop.
watch(inputEl, (element, _, onCleanup) => {
  if (!element || typeof ResizeObserver === 'undefined') return
  let width = 0
  let frame = 0
  const observer = new ResizeObserver(([entry]) => {
    if (element !== inputEl.value || !entry || entry.contentRect.width === width) return
    width = entry.contentRect.width
    // Writing height inside ResizeObserver can start another layout turn.
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(resizeMobileComposerTextarea)
  })
  observer.observe(element)
  onCleanup(() => {
    observer.disconnect()
    cancelAnimationFrame(frame)
  })
}, { flush: 'post' })

function resizeMobileComposerTextarea() {
  const element = inputEl.value
  if (!isMobile.value || !element) return
  element.style.height = 'auto'
  const minimumHeight = MOBILE_MIN_TEXTAREA_HEIGHT
  const nextHeight = Math.min(
    MOBILE_MAX_TEXTAREA_HEIGHT,
    Math.max(minimumHeight, element.scrollHeight),
  )
  mobileTextareaHeight.value = nextHeight
  // Keep the DOM constrained even when Vue sees the same numeric value and
  // therefore skips patching the inline height after the temporary `auto`.
  element.style.height = `${nextHeight}px`
}

function handleComposerFocus() {
  isInputFocused.value = true
  updateSkillCaret()
  nextTick(resizeMobileComposerTextarea)
}

function handleComposerBlur() {
  isInputFocused.value = false
  resetSkillCaret()
  nextTick(resizeMobileComposerTextarea)
}

// A touch on the action must not dismiss the keyboard and move the button
// before click dispatch. Keyboard focus navigation remains unchanged.
function preserveComposerFocus(event: PointerEvent) {
  if (isMobile.value && isInputFocused.value && event.button === 0) event.preventDefault()
}

function handleComposerTransitionEnd(event: TransitionEvent) {
  if (event.propertyName === 'grid-template-columns') resizeMobileComposerTextarea()
}

// --- Textarea resize via drag handle ---
function startResize(e: MouseEvent) {
  e.preventDefault()
  const startY = e.clientY
  const startHeight = textareaHeight.value
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'

  function onMove(ev: MouseEvent) {
    const delta = startY - ev.clientY // drag up = taller
    textareaHeight.value = Math.min(MAX_TEXTAREA_HEIGHT, Math.max(MIN_TEXTAREA_HEIGHT, startHeight + delta))
  }
  function onUp() {
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

function onInputKeydown(e: KeyboardEvent) {
  // Safari can report the candidate-confirmation key after compositionend.
  if (skillMentionComposing.value || e.isComposing || e.keyCode === 229) return
  // Alt/Option+Enter or Shift+Enter → insert newline (checked first, even
  // when popover is open, so /command<Alt+Enter> doesn't auto-apply).
  if (e.key === 'Enter' && (e.altKey || e.shiftKey)) {
    e.preventDefault()
    const el = inputEl.value
    if (el) {
      const start = el.selectionStart
      const end = el.selectionEnd
      messageInput.value = messageInput.value.slice(0, start) + '\n' + messageInput.value.slice(end)
      nextTick(() => {
        el.selectionStart = el.selectionEnd = start + 1
        updateSkillCaret()
        // Grow to fit content (capped), driven through textareaHeight so the
        // :style binding stays the single source of truth for the height.
        const fit = Math.min(Math.max(el.scrollHeight, MIN_TEXTAREA_HEIGHT), MAX_TEXTAREA_HEIGHT)
        textareaHeight.value = fit
      })
    }
    return
  }

  if (showPopover.value && filteredCommands.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectedIndex.value = (selectedIndex.value + 1) % filteredCommands.value.length
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectedIndex.value = (selectedIndex.value - 1 + filteredCommands.value.length) % filteredCommands.value.length
      return
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault()
      applyCommand(filteredCommands.value[selectedIndex.value])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      popoverDismissed.value = true
      return
    }
    return // popover open: don't process Enter below
  }

  if (showSkillMentionPopover.value) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      skillMentionDismissed.value = true
      return
    }
    const indexes = enabledSkillMentionIndexes.value
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && indexes.length) {
      e.preventDefault()
      const current = indexes.indexOf(skillMentionIndex.value)
      const direction = e.key === 'ArrowDown' ? 1 : -1
      skillMentionIndex.value = indexes[(current + direction + indexes.length) % indexes.length]!
      nextTick(() => document.getElementById('codex-skill-mention-' + skillMentionIndex.value)?.scrollIntoView({ block: 'nearest' }))
      return
    }
    if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && skillMentionIndex.value >= 0)) {
      e.preventDefault()
      const selected = filteredSkillMentions.value[skillMentionIndex.value]
      if (selected) applySkillMention(selected)
      return
    }
  }

  // Enter (no modifier) → send
  if (e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault()
    sendMessage()
  }
}

function applyCommand(item: CommandItem) {
  if (!item) return
  if(item.unavailable){invocationError.value=item.unavailable;return}
  invocationSelection.value=item.id?item:null
  messageInput.value = completeInvocation(item,messageInput.value)
  popoverDismissed.value = true
  nextTick(() => { inputEl.value?.focus() })
}

const msgCounter = { value: 0 }
function nextId(prefix: string) { return prefix + (++msgCounter.value) }

// safeParseJSON parses a JSON string, returning null on failure (instead of
// throwing). Used for event payloads whose input may be a stringified object.
function safeParseJSON(s: string): any {
  try { return JSON.parse(s) } catch { return null }
}

// Dedup: only skip an event if it's identical to the immediately preceding one
// (guards against relay batch re-send / reconnect). We intentionally do NOT dedup
// by content globally — claude -p's synthetic command replies (e.g. "No response
// requested.", "/model isn't available...") share text across history and new
// commands, so a global Set would wrongly swallow a new command's reply that
// matches a historical one.
function isDuplicate(type: string, text: string, target = messages.value): boolean {
  const last = target[target.length - 1]
  if (!last || last.type !== type) return false
  if ((last.content || '') === text) return true
  // Codex persists final answers in both event_msg and response_item. The
  // latter can include a local memory-citation envelope, so compare the
  // user-visible text for this adjacent agent-only fallback.
  return type === 'agent_text' && cleanContent(last.content || '') === cleanContent(text)
}

function eventCorrelation(evt: any) {
  const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : {}
  return {
    requestId: evt?.request_id || payload.request_id || '',
    msgId: evt?.msg_id || payload.msg_id || '',
  }
}

function messageCorrelation(message: any) {
  return {
    requestId: message?.request_id || message?.__request_id || '',
    msgId: message?.msg_id || message?.__msg_id || '',
  }
}

function correlationsConflict(left: ReturnType<typeof eventCorrelation>, right: ReturnType<typeof eventCorrelation>) {
  return Boolean(
    (left.requestId && right.requestId && left.requestId !== right.requestId)
    || (left.msgId && right.msgId && left.msgId !== right.msgId),
  )
}

function findMessageByCorrelation(correlation: ReturnType<typeof eventCorrelation>, target = messages.value) {
  if (!correlation.requestId && !correlation.msgId) return undefined
  return target.find((message: any) => {
    const candidate = messageCorrelation(message)
    if (correlationsConflict(correlation, candidate)) return false
    return Boolean(
      (correlation.msgId && candidate.msgId === correlation.msgId)
      || (correlation.requestId && candidate.requestId === correlation.requestId),
    )
  })
}

function applyCanonicalCorrelation(message: any, correlation: ReturnType<typeof eventCorrelation>) {
  if (correlation.requestId) {
    message.request_id = correlation.requestId
    message.__request_id = correlation.requestId
  }
  if (correlation.msgId) message.msg_id = correlation.msgId
}

// Keep native identity on the bubble itself: a later replay may arrive after
// arbitrary live events, or be reduced into a separate backward-page buffer.
function userMessageIdentity(evt: any) {
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
  const value = (key: string) => evt[key] || payload[key] || ''
  const scope = [value('session_id') || sessionId.value, value('agent_id')]
  const eventId = value('event_id')
  const userEventKey = eventId ? JSON.stringify([...scope, eventId]) : ''
  const turn = value('turn_id')
  const admitted = value('msg_id') && eventId === 'native-input:' + value('msg_id')
  const native = value('part_id') && /^codex:[^:]+:user:/.test(eventId)
  const rollout = Boolean(value('source_turn_id')) && /^jsonl:[^:]+:\d+:\d+$/.test(eventId)
    && String(turn).startsWith('turn:v1:codex:')
  return {
    userEventKey,
    rolloutEventKey: rollout ? userEventKey : '',
    codexTurnKey: String(turn).startsWith('turn:v1:codex:') && (admitted || native || rollout) ? JSON.stringify([...scope, turn]) : '',
    admissionEventKey: admitted ? userEventKey : '',
    userPartKey: value('part_id') ? JSON.stringify([...scope, value('source_turn_id') || value('turn_id'), value('part_id')]) : '',
    // Claude source_turn_id identifies its native user record even without part_id.
    userNativeKey: String(value('turn_id')).startsWith('turn:v1:claude-code:') && value('source_turn_id')
      ? JSON.stringify([...scope, value('source_turn_id')]) : '',
  }
}

function sameUserMessage(left: any, right: any): boolean {
  return Boolean(
    (left.userEventKey && left.userEventKey === right.userEventKey)
    || (left.rolloutEventKey && left.rolloutEventKey === right.rolloutEventKey)
    || (left.admissionEventKey && left.admissionEventKey === right.admissionEventKey)
    || (left.userPartKey && left.userPartKey === right.userPartKey)
    || (left.userNativeKey && left.userNativeKey === right.userNativeKey),
  )
}

function userIdentitiesConflict(left: any, right: any): boolean {
  return Boolean((left.userEventKey || left.userPartKey || left.userNativeKey)
    && (right.userEventKey || right.userPartKey || right.userNativeKey) && !sameUserMessage(left, right))
}

function preserveUserIdentity(message: any, identity: ReturnType<typeof userMessageIdentity>) {
  if (identity.rolloutEventKey) message.rolloutEventKey = identity.rolloutEventKey
  if (identity.codexTurnKey) message.codexTurnKey = identity.codexTurnKey
  if (identity.admissionEventKey) message.admissionEventKey = identity.admissionEventKey
  if (identity.userEventKey) message.userEventKey = identity.userEventKey
  if (identity.userPartKey) message.userPartKey = identity.userPartKey
  if (identity.userNativeKey) message.userNativeKey = identity.userNativeKey
}

// Each input can have one admission, one app-server item and one rollout line.
// Only join complementary sources so repeated text in a turn retains its count.
function findCodexInputEcho(target: any[], identity: ReturnType<typeof userMessageIdentity>, text: string, correlation: ReturnType<typeof eventCorrelation>) {
  if (!identity.codexTurnKey) return
  return target.find(row => row.codexTurnKey === identity.codexTurnKey && row.content === text
    && row.deliveryStatus !== 'failed' && !correlationsConflict(messageCorrelation(row), correlation)
    && !(identity.rolloutEventKey && row.rolloutEventKey)
    && !(identity.admissionEventKey && row.admissionEventKey)
    && !(identity.userPartKey && row.userPartKey))
}

function withoutExistingUserMessages(page: any[], existing: any[]): any[] {
  return page.filter(message => {
    if (message.type !== 'user_text') return true
    const match = existing.find(row => row.type === 'user_text' && sameUserMessage(row, message))
      || findCodexInputEcho(existing, message, message.content, messageCorrelation(message))
    if (!match) return true
    preserveUserIdentity(match, message)
    applyCanonicalCorrelation(match, messageCorrelation(message))
    return false
  })
}

const turnMetadataKeys = ['retry_of_turn_id', 'turn_id', 'source_turn_id', 'turn_status', 'turn_reason', 'turn_origin', 'turn_confidence', 'previous_turn_id', 'continuation_reason', 'actor_scope', 'flow_scope', 'content_class', 'classifier_version'] as const
function eventWithTurnMetadata(evt: any): Record<string, unknown> {
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
  const metadata: Record<string, unknown> = {}
  const eventId = evt.replay_reading_event_id ?? payload.replay_reading_event_id ?? evt.event_id ?? payload.event_id
  if (typeof eventId === 'string' && eventId) metadata.reading_event_id = eventId
  for (const key of turnMetadataKeys) {
    const value = evt[key] ?? payload[key]
    if (value !== undefined) metadata[key] = value
  }
  return metadata
}
function preserveTurnMetadata(message: any, evt: any): void {
  preserveTurnMetadataRecord(message, eventWithTurnMetadata(evt))
}
function preserveTurnMetadataRecord(message: any, metadata: Record<string, unknown>): void {
  const anchor = message.reading_event_id
  Object.assign(message, metadata)
  if (anchor) message.reading_event_id = anchor
}

function findAffectedFileChangeCard(target: any[], evt: any): any | undefined {
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
  const eventId = evt.event_id ?? payload.event_id
  const changeSetId = evt.change_set_id ?? payload.change_set_id
  const changeIndex = evt.change_index ?? payload.change_index
  const path = evt.path ?? payload.path
  return [...target].reverse().find((message: any) => message.type === 'agent_file_change'
    && message.fileChange?.files.some((file: any) => file.edits.some((edit: any) =>
      (eventId && edit.eventId === eventId)
      || (!eventId && edit.changeSetId === changeSetId && edit.changeIndex === changeIndex && file.path === path),
    )))
}

function processEvent(evt: any, target: any[] = messages.value, subagentOverride?: Record<string, any[]>, historical = false) {
  if (pendingResume && !historical && target === messages.value) {
    if (pendingResume.live.length < 512) { pendingResume.live.push(evt); return }
    // A very busy room can outgrow a pending resume. Rebuild from its current head.
    loadHistory(false)
  }
  const type = evt.type || evt.event_type
  if (type === 'user_message_receipt') {
    applySendReceipt({ ...evt.payload, ...evt }, historical)
    return
  }
  if (isKnownNonTimelineControlEvent(type)) return
  // Standalone live events have not yet been covered by a server window proof.
  // Preserve their display, but rebuild the next authoritative state from the verified pages.
  if (!historical && target === messages.value && type !== 'session_status') timelineDirty = true
  if (type === 'agent_text' || type === 'agent_reasoning') {
    if (historical) forgetLiveText(evt)
    else if (target === messages.value) rememberLiveText(evt, type)
  }
  if (type === 'agent_todo' && !evt.agent_id && !evt.payload?.agent_id) acceptAgentPlan(evt)
  if (type === 'agent_plan') {
    if (!evt.agent_id && !evt.payload?.agent_id) acceptAgentPlan(evt)
    return
  }
  const rootTarget = target
  const interactionBuckets = subagentOverride ?? subagentMessages.value
  // interaction_result is terminal control, not a timeline row. Resolve by the
  // request's canonical owner before agent routing, or buffer by request ID
  // until that owner appears.
  if (type === 'interaction_result') {
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
    const normalized = { ...payload, ...evt, request_id: evt.request_id || payload.request_id }
    const requestId = normalized.request_id
    const result = interactionResultResolution(normalized)
    if (requestId && result) recordInteractionResolution(result.type, requestId, result.resolution, evt, rootTarget, interactionBuckets)
    return
  }
  // P2: route sub-agent events to per-agent buckets; parent events keep default target
  target = resolveAgentTarget(evt, interactionBuckets, target)
  if (type === 'session_model_changed') {
    const model = evt.model || evt.payload?.model || ''
    if (!model) return
    const previousModel = evt.previous_model || evt.payload?.previous_model || ''
    const previousEffort = evt.previous_effort || evt.payload?.previous_effort || ''
    const effort = evt.effort || evt.payload?.effort || ''
    const modelChange = { previousModel, model, previousEffort, effort }
    const effortOnly = previousModel === model && !!previousEffort && !!effort && previousEffort !== effort
    const transition = modelChangeSummary(modelChange, value => value)
    if (!historical && evt.resync !== true && evt.payload?.resync !== true && evt.session_id === sessionId.value) currentModel.value = model
    if ((evt.reason || evt.payload?.reason) === 'initial_model') return
    const eventId = evt.event_id || evt.payload?.event_id
    if (eventId && target.some((message: any) => message.type === type && message.eventId === eventId)) return
    if (!eventId && isDuplicate(type, transition, target)) return
    target.push({ id: nextId('model'), type, role: 'agent', content: transition, modelChange, effortOnly, eventId, ...eventWithTurnMetadata(evt) })
  } else if (type === 'user_text') {
    const text = evt.text || evt.content || evt.payload?.text || evt.payload?.content || ''
    if (!text) return
    const eventID = eventCorrelation(evt).msgId || eventCorrelation(evt).requestId
    if (!supportsMessageAcceptanceReceipt.value && currentSessionAgent.value !== 'opencode' && !evt.agent_id && !evt.payload?.agent_id && evt.session_id === sessionId.value
      && eventID && receiptScope.value && pendingReceiptIds(receiptScope.value, sessionId.value).includes(eventID)) {
      delete recoveredReceipts.value[eventID]
      forgetStoredReceipt(eventID)
    }
    const identity = userMessageIdentity(evt)
    const retryTurn = evt.retry_of_turn_id || evt.payload?.retry_of_turn_id
    const echoTurn = evt.turn_id || evt.payload?.turn_id
    const retryEcho = echoTurn && target.find((m: any) => m.role === 'user' && m.turn_id === echoTurn && m.content === text
      && (retryTurn || (m.retry_of_turn_id && !m.userPartKey && !evt.msg_id && !evt.request_id))
      && !correlationsConflict(eventCorrelation(evt), messageCorrelation(m)))
    if (retryEcho) {
      preserveUserIdentity(retryEcho, identity)
      preserveTurnMetadata(retryEcho, evt)
      applyCanonicalCorrelation(retryEcho, eventCorrelation(evt))
      settleReplayLocalMessage(retryEcho, target, !!eventID)
      return
    }
    const correlation = eventCorrelation(evt)
    const existingByIdentity = target.find((message: any) => message.type === 'user_text' && sameUserMessage(message, identity))
      || findCodexInputEcho(target, identity, text, correlation)
    if (existingByIdentity) {
      settleReplayLocalMessage(existingByIdentity, target, !!eventID && !correlationsConflict(correlation,messageCorrelation(existingByIdentity)))
      existingByIdentity.__echo_reconciled = true
      preserveTurnMetadata(existingByIdentity, evt)
      preserveUserIdentity(existingByIdentity, identity)
      applyCanonicalCorrelation(existingByIdentity, eventCorrelation(evt))
      return
    }
    const correlated = findMessageByCorrelation(correlation, target)
    if (correlated) {
      settleReplayLocalMessage(correlated, target)
      preserveUserIdentity(correlated, identity)
      preserveTurnMetadata(correlated, evt)
      applyCanonicalCorrelation(correlated, correlation)
      correlated.__echo_reconciled = true
      return
    }
    // Native Claude JSONL echoes may omit both request_id and msg_id. A
    // turn_status/model row can separate them from the optimistic bubble.
    // Only consume the latest local user message once, never a historical
    // same-text message or an explicitly conflicting request.
    const latestUser = [...target].reverse().find((message: any) => message.type === 'user_text')
    // Admission echo and native Claude history are distinct transport events.
    // Bridge them once by canonical turn plus exact text, then retain the native
    // identity for later replay. A second native input cannot consume this row.
    const nativeTurn = evt.turn_id || evt.payload?.turn_id
    if (identity.userNativeKey && !correlation.msgId && !correlation.requestId
      && latestUser && !latestUser.userNativeKey
      && (messageCorrelation(latestUser).msgId || messageCorrelation(latestUser).requestId)
      && latestUser.deliveryStatus !== 'failed'
      && latestUser.turn_id === nativeTurn && latestUser.content === text) {
      settleReplayLocalMessage(latestUser, target, false)
      preserveUserIdentity(latestUser, identity)
      preserveTurnMetadata(latestUser, evt)
      latestUser.__echo_reconciled = true
      return
    }
    if (!historical && latestUser?.__msg_id && !latestUser.__echo_reconciled
      && latestUser.deliveryStatus !== 'failed'
      && latestUser.content === text
      && !userIdentitiesConflict(latestUser, identity)
      && !correlationsConflict(correlation, messageCorrelation(latestUser))) {
      settleReplayLocalMessage(latestUser, target, false)
      preserveUserIdentity(latestUser, identity)
      preserveTurnMetadata(latestUser, evt)
      applyCanonicalCorrelation(latestUser, correlation)
      latestUser.__echo_reconciled = true
      return
    }
    const last = target[target.length - 1]
    if (last?.type === 'user_text' && (last.content || '') === text
      && !userIdentitiesConflict(last, identity)
      && !correlationsConflict(correlation, messageCorrelation(last))) {
      const existing = last
      preserveUserIdentity(existing, identity)
      preserveTurnMetadata(existing, evt)
      applyCanonicalCorrelation(existing, correlation)
      existing.__echo_reconciled = true
      return
    }
    target.push({
      id: nextId('u'), type: 'user_text', role: 'user', content: text,
      ...identity,
      request_id: correlation.requestId,
      msg_id: correlation.msgId,
      ...eventWithTurnMetadata(evt),
    })
  } else if (type === 'agent_text') {
    // A: model started responding — end optimistic window (fallback if the
    // running status was missed, e.g. PTY race).
    awaitingStart.value = false
    let content = evt.text || evt.content || evt.payload?.text || evt.payload?.content || ''
    const usage = evt.usage || evt.payload?.usage
    const streamId = evt.stream_id || evt.payload?.stream_id
    const displayId = streamId ? contentStreamDisplayId(streamId) : undefined
    let streaming = evt.streaming ?? evt.payload?.streaming ?? false
    let streamCompleted = false
    if (streamId) {
      const update = contentStreams.accept({
        streamId,
        sequence: Number(evt.chunk_seq ?? evt.payload?.chunk_seq),
        byteOffset: Number(evt.byte_offset ?? evt.payload?.byte_offset ?? 0),
        content,
        final: evt.final ?? evt.payload?.final ?? false,
        totalBytes: Number(evt.total_bytes ?? evt.payload?.total_bytes) || undefined,
      })
      if (!update || (!update.changed && !update.transitionedToComplete)) return
      content = update.content
      streaming = !update.completed
      streamCompleted = update.completed
    }
    if (usage && target === messages.value) lastUsage.value = usage
    // Usage-only carrier (opencode step-finish / codex token_count): no text,
    // just token accounting. Attach it to the latest agent_text so the context
    // pill picks it up, instead of dropping the event.
    if (!content) {
      if (streamId && streamCompleted) {
        const last = findStreamMessage(target, 'agent_text', displayId)
        const completedTurn = evt.turn_id || evt.payload?.turn_id
        if (last && (!completedTurn || !last.turn_id || last.turn_id === completedTurn)) {
          last.streaming = false
          if (usage) last.usage = usage
          preserveTurnMetadata(last, evt)
        }
        return
      }
      if (usage) {
        // Usage-only frames describe accounting, not authorship. A denied
        // turn can have usage but no text. Never reassign its predecessor.
        const usageTurn = evt.turn_id || evt.payload?.turn_id
        for (let i = target.length - 1; i >= 0; i--) {
          const row = target[i]
          if (row.type !== 'agent_text') continue
          if (usageTurn && row.turn_id !== usageTurn) continue
          row.usage = usage
          break
        }
      }
      return
    }
    const merged = streamId ? 'legacy' : mergeRevisionedPart(target, {
      type: 'agent_text', text: content,
      message_id: evt.message_id || evt.payload?.message_id,
      part_id: evt.part_id || evt.payload?.part_id,
      revision: evt.revision || evt.payload?.revision,
      snapshot: evt.snapshot ?? evt.payload?.snapshot,
      event_id: evt.event_id || evt.payload?.event_id,
      previous_event_id: evt.previous_event_id || evt.payload?.previous_event_id,
      replace: evt.replace ?? evt.payload?.replace,
      streaming: evt.streaming ?? evt.payload?.streaming ?? false,
      usage,
      ...eventWithTurnMetadata(evt),
    })
    if (merged !== 'legacy') return
    if (streamId) {
      const existing = findStreamMessage(target, 'agent_text', displayId)
      if (existing) {
        if (displayId !== streamId && isReplayPrefix(existing, content, streamCompleted, evt.replace ?? evt.payload?.replace)) return
        existing.content = content
        existing.streaming = streaming
        if (usage) existing.usage = usage
        preserveTurnMetadata(existing, evt)
      } else if (content) {
        target.push({
          id: nextId('a'), type: 'agent_text', role: 'agent',
          content, streaming, usage, streamId: displayId, ...eventWithTurnMetadata(evt),
        })
      }
      return
    }
    const identity = eventWithTurnMetadata(evt)
    const rollout = String(identity.turn_id).startsWith('turn:v1:codex:') && /^jsonl:/.test(String(identity.reading_event_id))
    if (!rollout && isDuplicate('agent_text', content, target)) {
      preserveTurnMetadata(target[target.length - 1], evt)
      return
    }
    const last = target[target.length - 1]
    if (!rollout && last && last.type === 'agent_text' && last.streaming && !content.startsWith('\n')) {
      last.content += content
      if (!streaming) last.streaming = false
      if (usage) last.usage = usage
      preserveTurnMetadata(last, evt)
    } else {
      target.push({ id: nextId('a'), type: 'agent_text', role: 'agent', content, streaming, usage, ...eventWithTurnMetadata(evt) })
    }
  } else if (type === 'agent_reasoning') {
    let content = evt.text || evt.content || evt.payload?.text || evt.payload?.content || ''
    const streamId = evt.stream_id || evt.payload?.stream_id
    const displayId = streamId ? contentStreamDisplayId(streamId) : undefined
    if (streamId) {
      const update = contentStreams.accept({
        streamId,
        sequence: Number(evt.chunk_seq ?? evt.payload?.chunk_seq),
        byteOffset: Number(evt.byte_offset ?? evt.payload?.byte_offset ?? 0),
        content,
        final: evt.final ?? evt.payload?.final ?? false,
        totalBytes: Number(evt.total_bytes ?? evt.payload?.total_bytes) || undefined,
      })
      if (!update || (!update.changed && !update.transitionedToComplete)) return
      content = update.content
      const existing = findStreamMessage(target, 'agent_reasoning', displayId)
      if (existing) {
        if (displayId !== streamId && isReplayPrefix(existing, content, update.completed, evt.replace ?? evt.payload?.replace)) return
        existing.content = content
        existing.streaming = !update.completed
        preserveTurnMetadata(existing, evt)
      } else if (content) {
        target.push({
          id: nextId('or'), type: 'agent_reasoning', role: 'agent',
          content, streaming: !update.completed, streamId: displayId, ...eventWithTurnMetadata(evt),
        })
      }
      return
    }
    if (!content) return
    const merged = mergeRevisionedPart(target, {
      type: 'agent_reasoning', text: content,
      message_id: evt.message_id || evt.payload?.message_id,
      part_id: evt.part_id || evt.payload?.part_id,
      revision: evt.revision || evt.payload?.revision,
      snapshot: evt.snapshot ?? evt.payload?.snapshot,
      event_id: evt.event_id || evt.payload?.event_id,
      previous_event_id: evt.previous_event_id || evt.payload?.previous_event_id,
      replace: evt.replace ?? evt.payload?.replace,
      streaming: evt.streaming ?? evt.payload?.streaming ?? false,
      ...eventWithTurnMetadata(evt),
    })
    if (merged === 'legacy') {
      if (isDuplicate('agent_reasoning', content, target)) preserveTurnMetadata(target[target.length - 1], evt)
      else target.push({ id: nextId('or'), type: 'agent_reasoning', role: 'agent', content, streaming: false, ...eventWithTurnMetadata(evt) })
    }
  } else if (type === 'agent_retry') {
    const partId = evt.part_id || evt.payload?.part_id
    const existing = partId && target.find((m: any) => m.type === 'agent_retry' && m.partId === partId)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    target.push({
      id: nextId('or'), type: 'agent_retry', role: 'agent', partId,
      attempt: evt.attempt || evt.payload?.attempt || 1,
      error: evt.error || evt.payload?.error || '',
      retryAt: evt.retry_at || evt.payload?.retry_at,
      ...eventWithTurnMetadata(evt),
    })
  } else if (type === 'agent_compaction') {
    const partId = evt.part_id || evt.payload?.part_id
    const existing = partId && target.find((m: any) => m.type === 'agent_compaction' && m.partId === partId)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    target.push({
      id: nextId('oc'), type: 'agent_compaction', role: 'agent', partId,
      auto: evt.auto ?? evt.payload?.auto ?? false,
      overflow: evt.overflow ?? evt.payload?.overflow ?? false,
      ...eventWithTurnMetadata(evt),
    })
  } else if (type === 'agent_file_change') {
    fileChangeReducer.accept(evt, target)
    const card = findAffectedFileChangeCard(target, evt)
    if (card) preserveTurnMetadata(card, evt)
  } else if (isOpenCodeStructuredType(type)) {
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
    mergeStructuredPart(target, {
      ...payload,
      ...evt,
      type,
      session_id: evt.session_id || payload.session_id,
      message_id: evt.message_id || payload.message_id,
      part_id: evt.part_id || payload.part_id,
      todos: evt.todos || payload.todos || [],
    })
  } else if (type === 'tool_call') {
    const callId = evt.call_id || evt.payload?.call_id
    if (!callId) return
    const tool = evt.tool || evt.payload?.tool || ''
    const input = evt.input || evt.payload?.input
    const inputDesc = formatToolInput(tool, input)
    const pending = pendingToolResults.get(callId)
    const existing = target.find(message => message.type === 'tool_call' && message.call_id === callId)
    if (existing) {
      existing.tool = tool
      existing.input = input
      existing.inputDesc = inputDesc
      preserveTurnMetadata(existing, evt)
      if (pending) {
        existing.output = pending.output
        existing.output_ref = pending.output_ref
        existing.status = pending.status
        preserveTurnMetadataRecord(existing, pending.metadata)
      }
    } else {
      target.push({
        id: nextId('t'), type: 'tool_call', call_id: callId,
        tool, input, inputDesc,
        output: pending?.output ?? null, output_ref: pending?.output_ref, status: pending?.status ?? 'running',
        expanded: false, outputExpanded: false,
        ...eventWithTurnMetadata(evt),
        ...(pending?.metadata ?? {}),
      })
    }
    if (pending) pendingToolResults.delete(callId)
  } else if (type === 'tool_result') {
    const callId = evt.call_id || evt.payload?.call_id
    let output = evt.output ?? evt.payload?.output ?? evt.result ?? evt.payload?.result
    if (!callId) return
    const streamId = evt.stream_id || evt.payload?.stream_id
    const outputRef = historical ? evt.output_ref : undefined
    if (outputRef && streamId) {
      if (!(evt.final ?? evt.payload?.final) || !contentStreams.completeDeferredStream(streamId)) return
    }
    let resultStatus = 'completed'
    if (streamId && !outputRef) {
      const update = contentStreams.accept({
        streamId,
        replacesStreamId: replacedCodexToolStreamId(streamId, callId),
        sequence: Number(evt.chunk_seq ?? evt.payload?.chunk_seq),
        byteOffset: Number(evt.byte_offset ?? evt.payload?.byte_offset ?? 0),
        content: output ?? '',
        final: evt.final ?? evt.payload?.final ?? false,
        totalBytes: Number(evt.total_bytes ?? evt.payload?.total_bytes) || undefined,
      })
      if (!update || (!update.changed && !update.transitionedToComplete)) return
      output = update.content
      resultStatus = update.completed ? 'completed' : 'running'
    }
    resultStatus = toolOutcome(evt, resultStatus)
    const computerUse = evt.computer_use ?? evt.payload?.computer_use
    // A terminal CUA result may arrive before (or without) the call event.
    // A late start merges into this row, preserving the confirmed outcome.
    // Find last matching tool_call (matches iOS app lastIndex logic)
    let idx = -1
    for (let i = target.length - 1; i >= 0; i--) {
      if (target[i].type === 'tool_call' && target[i].call_id === callId) {
        idx = i
        break
      }
    }
    if (idx >= 0) {
      if (outputRef || output != null) {
        target[idx].output_ref = outputRef
        target[idx].output = outputRef ? null : output
      }
      if (computerUse) target[idx].computerUse = computerUse
      target[idx].status = resultStatus
      preserveTurnMetadata(target[idx], evt)
    } else if (computerUse && (evt.tool ?? evt.payload?.tool) === 'cua_repl/js') {
      target.push({ id: nextId('t'), type: 'tool_call', call_id: callId, tool: 'cua_repl/js',
        computerUse, output: output ?? null, status: resultStatus, expanded: false, outputExpanded: false,
        ...eventWithTurnMetadata(evt) })
    } else {
      // tool_call hasn't been created yet (out-of-order replay) — buffer the
      // result so it's applied when the matching tool_call arrives.
      pendingToolResults.set(callId, { output: outputRef ? null : output ?? null, output_ref: outputRef, status: resultStatus, metadata: eventWithTurnMetadata(evt) })
    }
  } else if (type === 'error') {
    // Durable OpenCode errors can arrive both as live events and replay_batch.
    // Use the daemon's stable event_id (falling back to message_id) so refresh
    // and reconnect never render the same assistant error twice.
    const code = evt.code || evt.payload?.code
    // Older relays could persist control errors. They are not assistant replies.
    if ((evt.operation ?? evt.payload?.operation) === 'session_interrupt' ||
        (code || evt.error || evt.payload?.error) === 'queue_hold_failed') return
    const errorText = code === 'codex_model_not_found' ? t('session.codex_model_not_found') : evt.error || evt.content || evt.payload?.error || evt.payload?.content || 'Unknown error'
    const eventKey = evt.event_id || evt.payload?.event_id || (evt.message_id || evt.payload?.message_id ? `message:${evt.message_id || evt.payload?.message_id}` : '')
    const existing = eventKey && target.find((m: any) => m.type === 'error' && m.eventKey === eventKey)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    target.push({
      id: nextId('e'), type: 'error', role: 'agent', content: errorText, error: errorText,
      code,
      eventKey, message_id: evt.message_id || evt.payload?.message_id, ...eventWithTurnMetadata(evt),
    })
  } else if (type === 'turn_status') {
    const turnId = evt.turn_id || evt.payload?.turn_id
    const turnStatus = evt.turn_status || evt.payload?.turn_status
    if (!turnId || !turnStatus) return
    if (stopRecord.value?.pending && !evt.is_subagent && !evt.payload?.is_subagent && turnId === stopRecord.value.target && !evt.agent_id && !evt.payload?.agent_id
        && (!evt.session_id || evt.session_id === sessionId.value)) {
      if (turnStatus === 'completed') stopResult('session.stop_completed')
      if (turnStatus === 'interrupted') stopResult('session.stop_interrupted')
      if (turnStatus === 'failed') stopResult('session.stop_failed')
    }
    if (['completed', 'failed', 'interrupted', 'abandoned'].includes(turnStatus)) {
      for (const message of target) {
        if (message.turn_id === turnId) message.streaming = false
      }
    }
    const eventId = evt.event_id || evt.payload?.event_id
    const existing = eventId && target.find((message: any) => message.type === 'turn_status' && message.eventId === eventId)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    target.push({ id: nextId('ts'), type: 'turn_status', role: 'agent', eventId, ...eventWithTurnMetadata(evt) })
  } else if (type === 'session_status') {
    // Historical lifecycle belongs to past turns; replay_end supplies current state.
    if (historical) return
    const s = evt.status || evt.payload?.status
    if (s) {
      status.value = s
      statusReady.value = true
    }
    // A: first executing status from daemon ends the optimistic window.
    if (s === 'running' || s === 'busy' || s === 'retry' || s === 'waiting') awaitingStart.value = false
    // During a session switch, capture the turn start time from the last
    // executing status (busy/running/waiting) so the timer can resume the
    // accumulated elapsed instead of restarting from zero.
    if (sessionSwitching && isInProgressStatus(s)) {
      const ts = evt.turn_started_at || evt.payload?.turn_started_at
      if (ts) resumeStartAt = new Date(ts).getTime()
    }
    if (evt.exit_reason || evt.payload?.exit_reason) exitReason.value = evt.exit_reason || evt.payload.exit_reason
    if (evt.exited_at || evt.payload?.exited_at) exitedAt.value = evt.exited_at || evt.payload.exited_at
  } else if (type === 'command_receipt') {
    target.push({
      id: nextId('r'), type: 'command_receipt',
      command: evt.command || '', receiptStatus: evt.receipt_status || 'success',
      message: evt.message || '',
      ...eventWithTurnMetadata(evt),
    })
  } else if (type === 'approval_request') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const tool = evt.tool || evt.payload?.tool || ''
    const input = evt.input || evt.payload?.input
    const requestTarget = claimInteractionRequestTarget(evt, 'approval_request', requestId, rootTarget, target, interactionBuckets)
    const request = upsertInteractionRequest(requestTarget, 'approval_request', requestId, {
      id: nextId('ap'), type: 'approval_request', request_id: requestId,
      call_id: evt.call_id || evt.payload?.call_id,
      tool, input,
      permissionName: evt.permission_name || evt.payload?.permission_name || '',
      patterns: evt.patterns || evt.payload?.patterns || [],
      always: evt.always || evt.payload?.always || [],
      metadata: evt.metadata || evt.payload?.metadata,
      toolMessageId: evt.tool_message_id || evt.payload?.tool_message_id,
      toolCallId: evt.tool_call_id || evt.payload?.tool_call_id,
      permissionVersion: evt.permission_version || evt.payload?.permission_version,
      approvalKind: evt.approval_kind || evt.payload?.approval_kind,
      availableDecisions: evt.available_decisions || evt.payload?.available_decisions || [],
      securityContext: evt.security_context || evt.payload?.security_context,
      command: evt.command || evt.payload?.command,
      cwd: evt.cwd || evt.payload?.cwd,
      description: evt.description || evt.payload?.description,
      inputDesc: evt.command || evt.payload?.command || evt.description || evt.payload?.description || formatToolInput(tool, input),
      ...eventWithTurnMetadata(evt),
    })
    preserveTurnMetadata(request, evt)
    consumeInteractionResolution('approval_request', requestId, request, requestTarget)
  } else if (type === 'approval_resolved') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const approved = evt.approved ?? evt.payload?.approved
    const action = evt.action || evt.payload?.action || (approved ? 'once' : 'reject')
    const resolution = { action, reason: evt.reason || evt.payload?.reason }
    recordInteractionResolution('approval_request', requestId, resolution, evt, rootTarget, interactionBuckets)
  } else if (type === 'question_request') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const questions = evt.questions || evt.payload?.questions
    if (!Array.isArray(questions) || questions.length === 0) return
    const requestTarget = claimInteractionRequestTarget(evt, 'question_request', requestId, rootTarget, target, interactionBuckets)
    const request = upsertInteractionRequest(requestTarget, 'question_request', requestId, {
      id: nextId('oq'),
      questions,
      autoResolutionMs: evt.auto_resolution_ms || evt.payload?.auto_resolution_ms,
      ...eventWithTurnMetadata(evt),
      toolMessageId: evt.tool_message_id || evt.payload?.tool_message_id,
      toolCallId: evt.tool_call_id || evt.payload?.tool_call_id,
    })
    preserveTurnMetadata(request, evt)
    consumeInteractionResolution('question_request', requestId, request, requestTarget)
  } else if (type === 'question_resolved') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const resolution = {
      answers: evt.answers || evt.payload?.answers || [],
      rejected: !!(evt.rejected ?? evt.payload?.rejected),
      reason: evt.reason || evt.payload?.reason,
      redacted: !!(evt.redacted ?? evt.payload?.redacted),
    }
    recordInteractionResolution('question_request', requestId, resolution, evt, rootTarget, interactionBuckets)
  } else if (type === 'mcp_elicitation_request') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const requestTarget = claimInteractionRequestTarget(evt, 'mcp_elicitation_request', requestId, rootTarget, target, interactionBuckets)
    const request = upsertInteractionRequest(requestTarget, 'mcp_elicitation_request', requestId, {
      id: nextId('mcp'), mcpServer: evt.mcp_server || evt.payload?.mcp_server,
      elicitationMode: evt.elicitation_mode || evt.payload?.elicitation_mode,
      elicitationId: evt.elicitation_id || evt.payload?.elicitation_id,
      elicitationSchema: evt.elicitation_schema || evt.payload?.elicitation_schema,
      elicitationSession: (evt.elicitation_session ?? evt.payload?.elicitation_session) === true,
      message: evt.message || evt.payload?.message, url: evt.url || evt.payload?.url,
      ...eventWithTurnMetadata(evt),
    })
    preserveTurnMetadata(request, evt)
    consumeInteractionResolution('mcp_elicitation_request', requestId, request, requestTarget)
  } else if (type === 'mcp_elicitation_resolved') {
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const resolution = { sessionGranted: (evt.elicitation_session ?? evt.payload?.elicitation_session) === true, action: evt.action || evt.payload?.action, reason: evt.reason || evt.payload?.reason, redacted: !!(evt.redacted ?? evt.payload?.redacted) }
    recordInteractionResolution('mcp_elicitation_request', requestId, resolution, evt, rootTarget, interactionBuckets)
  } else if (type === 'interactive_resolved') {
    const payload = evt.payload ?? evt
    const requestId = evt.request_id || payload.request_id
    if (requestId) recordInteractionResolution('interactive_prompt', requestId, { selectedChoice: payload.choice, reason: payload.status || 'submitted', resultUnknown: false }, evt, rootTarget, interactionBuckets)
  } else if (type === 'interactive_prompt') {
    // Daemon scanned a selection menu the agent's TUI drew to the PTY (e.g. a
    // host PreToolUse hook's "Do you want to proceed? ❶Yes ❷No" prompt that
    // never reaches JSONL). Render an inline numbered-choice card; the user's
    // selection is sent back via interactive_response.
    const requestId = evt.request_id || evt.payload?.request_id
    if (!requestId) return
    const existing = target.find((m: any) => m.type === 'interactive_prompt' && m.request_id === requestId)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    const rawInput = evt.input || evt.payload?.input
    let promptText = ''
    let options: Array<{ index: string; label: string }> = []
    if (rawInput) {
      const inp = typeof rawInput === 'string' ? safeParseJSON(rawInput) : rawInput
      promptText = inp?.prompt || ''
      if (Array.isArray(inp?.options)) options = inp.options
    }
    target.push({
      id: nextId('ip'), type: 'interactive_prompt', request_id: requestId,
      prompt: promptText, options, status: 'pending', selectedChoice: '',
      ...eventWithTurnMetadata(evt),
    })
    consumeInteractionResolution('interactive_prompt', requestId, target[target.length - 1], target)
  } else {
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {}
    const stableIdentity = unknownTimelineEventIdentity(evt, type)
    const existing = stableIdentity && target.find((message: any) => message.type === type && message.eventKey === stableIdentity)
    if (existing) {
      preserveTurnMetadata(existing, evt)
      return
    }
    target.push({
      id: stableIdentity ? `unknown:${stableIdentity}` : nextId('unknown'), type, role: 'agent',
      eventKey: stableIdentity || '', content: evt.text ?? evt.content ?? payload.text ?? payload.content ?? '',
      ...eventWithTurnMetadata(evt),
    })
  }
}

// --- Live content frame batching -------------------------------------------
// Managed agents emit dozens of agent_text/agent_reasoning/tool_result chunks
// per second; reducing each chunk synchronously with its own reactive commit
// and auto-scroll dominates output latency. Batchable live content is coalesced
// into one ordered flush per animation frame (plus a short timer fallback for
// background tabs); every other live event flushes pending content first so
// control events never reorder ahead of it.
function applyLiveContent(event: any) {
  if (accessDenied.value || cachePrivacyBlocked.value) return
  const key = overlapKey(event)
  if (key && replayOverlap.delete(key)) return
  if (key) liveOverlap.add(key)
  processEvent(event)
}

function isBatchableLiveContent(msg: any): boolean {
  const type = msg.type || msg.event_type
  if (type === 'agent_text' || type === 'agent_reasoning') return true
  if (type === 'tool_result') return Boolean(msg.streaming ?? msg.payload?.streaming)
  return false
}

const liveContentContextKey = computed(() => `${sessionId.value || ''}::${focusedSubAgentId.value || ''}`)

const liveContentBatcher = createLiveSessionEventBatcher<any>({
  flush(events) {
    if (events.length === 0) return
    // Capture follow intent before reduction: a user reading history must not
    // be yanked back to the bottom by output they never followed.
    const shouldFollow = autoScroll.value
    for (const evt of events) {
      applyLiveContent(evt)
      if ((evt.type || evt.event_type) === 'tool_result') {
        const callId = evt.call_id || evt.payload?.call_id
        if (callId) clearToolTimeout(callId)
      }
    }
    if (shouldFollow) nextTick(() => { if (autoScroll.value) scrollToBottom() })
  },
})

function enqueueLiveContent(msg: any): void {
  liveContentBatcher.enqueue(liveContentContextKey.value, msg)
}

function flushLiveContent(): void {
  liveContentBatcher.flushNow()
}

function processImmediateLiveEvent(msg: any, options?: { scroll?: boolean }): void {
  scheduleHistoryPreview()
  flushLiveContent()
  applyLiveContent(msg)
  if (options?.scroll) {
    if (autoScroll.value) {
      const context = loadKey.value
      nextTick(() => { if (context === loadKey.value && autoScroll.value) scrollToBottom() })
    } else {
      hasUnreadReply.value = true
      if (msg.type === 'approval_request') unreadApprovalId.value = msg.request_id || msg.payload?.request_id || ''
    }
  }
}

// Exposed for focused integration tests of the actual event-consumer path.
defineExpose({ processEvent, messages, status, currentOpenCodeAgent })

// Composite load key: session id + (optional) focused sub-agent id. A change
// covers every transition — session switch, entering / leaving the focused
// sub-agent view, and switching between sub-agents — so a single watcher drives
// state reset + history reload instead of one watcher per dimension.
const continuity=useSessionContinuity({
  owner:()=>receiptScope.value && sessionId.value && !accessDenied.value && !cachePrivacyBlocked.value ?
    {session:sessionId.value,host:currentSession.value.daemon_id,scope:receiptScope.value}:null,
  authorized:()=>!!connected.value && !focusedSubAgentId.value && !accessDenied.value && !cachePrivacyBlocked.value &&
    !isLoading.value && latestCursor.value!==undefined && !!receiptScope.value,
  visible:()=>!originQuery.value&&!requestDeepLinkId.value&&!toolbarOverflowOpen.value&&!document.querySelector('dialog[open],[aria-modal=true]'),
  replay:()=>latestCursor.value,
  catchUp:()=>{
    if (!connected.value || isLoading.value || latestRequest.value!==null || isLoadingBackward.value)return false
    requestLatestPage()
    return latestRequest.value!==null
  },
  canOpenUnreadWindow:target=>!!loadedMinId.value && BigInt(target.id)<BigInt(loadedMinId.value)
    && !progressData.value && continuity.view.value?.basis!=='away',
  async prepareSaved(key) {
    // A preview is not proof that the target exists in the committed DOM.
    // Let the outstanding fill finish before choosing main vs authorized history.
    const context=loadKey.value
    async function settled(){
      if(isLoadingBackward.value)await new Promise<void>(resolve=>{
        const done=()=>{stop();window.clearTimeout(timer);resolve()}
        const timer=window.setTimeout(done,3500)
        const stop=watch([loadKey,isLoadingBackward],()=>{
          if(loadKey.value!==context || !isLoadingBackward.value)done()
        },{flush:'post'})
      })
      await nextTick()
    }
    const find=()=>timelineBeforeToolFilter.value.find(m=>m.readingAlias===key || (m.reading_event_id||m.event_id)===key)
    await settled()
    if(context!==loadKey.value)return
    // A recent anchor can be one page behind live events. Never chase a
    // distant target through unbounded history.
    if(!find() && hasMore.value && loadedMinId.value &&
        !isLoadingBackward.value && !isLoading.value && latestRequest.value===null && messagesEl.value){
      const cursor=loadedMinId.value
      beginHistoryFill({mode:'older',baselineContentHeight:messagesEl.value.scrollHeight,requestedCursor:cursor})
      if(requestOlderHistoryPage(cursor,48))await settled()
    }
    if(context!==loadKey.value)return
    const row=find()
    if(row){replyWindow.reveal(String(row.id));await nextTick()}
  },
  async prepareUnread(target) {
    // Fetch at most one adjacent page. Remote targets still use the isolated
    // /around window, never a walk through every intervening page.
    const session=sessionId.value
    if(!target.key || !hasMore.value || isLoadingBackward.value || isLoading.value ||
        latestRequest.value!==null || !loadedMinId.value || !messagesEl.value ||
        BigInt(target.id)>=BigInt(loadedMinId.value))return
    const cursor=loadedMinId.value
    beginHistoryFill({mode:'older',baselineContentHeight:messagesEl.value.scrollHeight,requestedCursor:cursor})
    if(!requestOlderHistoryPage(cursor,48))return
    await new Promise<void>(resolve=>{
      const done=()=>{stop();window.clearTimeout(timer);resolve()}
      const timer=window.setTimeout(done,3500)
      const stop=watch([sessionId,isLoadingBackward],()=>{
        if(sessionId.value!==session || !isLoadingBackward.value)done()
      },{flush:'post'})
    })
    if(sessionId.value!==session||target.key!==unreadTarget.value?.key||
        !autoScroll.value || progressData.value || originQuery.value)return
    const row=timelineBeforeToolFilter.value.find(message=>message.readingAlias===target.key || (message.reading_event_id||message.event_id)===target.key)
    if(row){replyWindow.reveal(String(row.id));await nextTick()}
  },
  container:messagesEl,following:autoScroll,
  groups:openToolGroups,
  showOrigin:(q,offset)=>{originOffset.value=offset;readingOrigin.value=true;manualOrigin.value=q},inset:()=>Math.max(messageBottomClearance.value, readCutoff.value)
})
// The router can drop the owner before onBeforeUnmount. Capture the
// departing visit while the old session and its authorization still match.
onBeforeRouteLeave(() => { continuity.finish() })

const returnView=continuity.view,unreadTarget=continuity.first
const progressVisible=ref(false)
const progress=useWorkProgress(returnView,()=>!!connected.value && !cachePrivacyBlocked.value && !accessDenied.value && !focusedSubAgentId.value,
  ()=>{if(autoScroll.value && !originQuery.value && !requestDeepLinkId.value && !route.query.event_id && continuity.saved.value?.following!==false)void nextTick(()=>{if(continuity.allowInitialLanding() && autoScroll.value)jumpProgress()})})
const progressData=progress.data,progressFailed=progress.failed
const progressAnchor=computed(()=>{
  if(!progressData.value||focusedSubAgentId.value)return
  const key=progressData.value.boundary
  if(!key)return
  for(const reply of visibleReplies.value.visible){
    const row=visibleReplyParts(reply).find((m:any)=>(m.reading_event_id||m.event_id)===key)
    if(row)return row.id
  }
})
let jumpingToProgress = false
function jumpProgress(){
  const parent=messagesEl.value,node=parent?.querySelector<HTMLElement>('.recap')
  if(parent&&node){
    autoScroll.value=false
    jumpingToProgress = true
    requestAnimationFrame(() => requestAnimationFrame(() => { jumpingToProgress = false }))
    parent.scrollTop+=node.getBoundingClientRect().top-parent.getBoundingClientRect().top-30
  }
}
watch([progressData,progressAnchor],(_,__,cleanup)=>{
  progressVisible.value=false
  const root=messagesEl.value,card=root?.querySelector('.recap')
  if(!root||!card||typeof IntersectionObserver==='undefined')return
  const observer=new IntersectionObserver(([entry])=>{progressVisible.value=!!entry?.isIntersecting},{root})
  observer.observe(card)
  cleanup(()=>observer.disconnect())
},{flush:'post'})
async function extendProgress(){
  const ref=returnView.value?.ref
  await continuity.status()
  if(ref && ref===returnView.value?.ref)await progress.load(true)
}
function openWorkEvidence(e:Decision|WorkEntry){
  const v=returnView.value
  if(!v||accessDenied.value||!connected.value)return
  const params=new URLSearchParams({event_id:e.id,row:v.row,daemon_id:v.daemon_id})
  if('request_id' in e){
    params.set('request_id',e.request_id)
    originDecision.value=e
    const target=renderMessages.value.find(m=>m.request_id===e.request_id && m.type===e.kind+'_request' &&
      e.key && (m.reading_event_id||m.event_id)===e.key && (!e.turn_id||m.turn_id===e.turn_id))
    const el=target&&Array.from(messagesEl.value?.querySelectorAll<HTMLElement>('[data-history-message-id]')||[])
      .find(n=>n.dataset.historyMessageId===String(target.id))
    if(el && readingElement(el) && e.state==='open' && !blockedTurn(target) && !interactionCardsDisabled.value){
      originDecision.value=undefined
      document.querySelector<HTMLDialogElement>('.progress-panel[open]')?.close()
      autoScroll.value=false
      readingElement(el)!.scrollIntoView({block:'center'})
      readingElement(el)!.animate?.([{backgroundColor:'#e8a03136'},{backgroundColor:'transparent'}],{duration:1500})
      return
    }
  }
  const container=messagesEl.value
  const card=container?.querySelector('.recap')
  evidenceAnchor=container&&card?{container,offset:card.getBoundingClientRect().top}:undefined
  evidenceFromProgress.value=true
  manualOrigin.value=params.toString()
}
const loadKey = computed(() => sessionId.value + '::' + (route.query.subagent as string || ''))
watch(loadKey, () => {
  freshSessionIds.value.delete(sessionId.value)
  cancelSwitchRequest()
}, { flush: 'sync' })

// Local DevTools timing from navigation to Vue committing the first visible rows.
watch([loadKey, () => renderMessages.value.length > 0, () => isLoading.value], () => {
  if (historyLoadStart === undefined || !renderMessages.value.length) return
  const source = cachedHistory.value.length ? previewSource : 'replay'
  const name = 'pocketctl.session.first-content.' + source
  performance.clearMeasures?.(name)
  performance.measure?.(name, { start: historyLoadStart, detail: { evictions: { ...personalReadCache.evictions }, switches: { ...switchStats } } })
  historyLoadStart = undefined
}, { flush: 'post' })

// Watch for session switch / focus change — clear messages and replay new context
watch(loadKey, (newKey, oldKey) => {
  reasoningState.reset()
  rememberRecentView()
  evidenceEntry = !!(route.query.request_id || route.query.event_id)
  cancelReceiptLookup()
  recoveredReceipts.value = {}
  lastChecked.value = {}
  receiptEvidence.clear()
  unreadApprovalId.value = ''
  openToolGroups.value = Object.create(null)
  autoScroll.value = true
  sessionFullscreen.value = false
  if (newKey && newKey !== oldKey) {
    promptReading.value = false
    clearStopRequest()
    stopError.value = ''
    clearAllToolTimeouts()   // reset tool timeout guards on session switch
    for (const timer of interactionSubmitTimers.values()) clearTimeout(timer)
    interactionSubmitTimers.clear()
    interactionResolutions.clear()
    interruptPendingDraft.value = ''
    liveContentBatcher.reset(newKey) // drop live chunks still bound to the old context
    fileChangePanelOpen.value = false
    mobileFileChange.value = null
    fileChangeOpener.value = null
    resetReplayTrustBuffers()
    // Gate runtime rendering and timer recovery until replay supplies the
    // target session's authoritative lifecycle snapshot.
    sessionSwitching = true
    resumeStartAt = null
    replayStatusResolved = false
    runtimeSnapshotReady.value = false
    discardTurnTimer()
    lastUsage.value = null  // reset context usage on session switch
    messages.value = []
    subagentMessages.value = {}
    childrenToken.value = {}
    status.value = 'unknown'
    statusReady.value = false
    awaitingStart.value = false  // A: reset optimistic window on session switch
    exitReason.value = ''
    exitedAt.value = ''
    commandsCache.value = []
    const nextSession = allSessions.value.find((item: any) => item.session_id === sessionId.value)
    currentModel.value = nextSession?.model || '' // immediate persisted fallback; refreshed by get_session_meta below
    dshModels.value = []; dshSettingsPending.value = ''; dshSettingsError.value = ''
    currentEffort.value = '' // clear; refilled by authoritative get_session_meta
    inputEl.value?.blur()
    isInputFocused.value = false
    currentPermission.value = undefined
    permissionMutable.value = false
    permissionMutableModes.value = []
    pendingPermission.value = undefined
    if (permissionTimer) { clearTimeout(permissionTimer); permissionTimer = null }
    sessionAgents.value = []
    currentOpenCodeAgent.value = ''
    sessionAgentsLoading.value = false
    sessionAgentError.value = ''
    sessionAgentSubmitting.value = false
    if (sessionAgentListTimer) { clearTimeout(sessionAgentListTimer); sessionAgentListTimer = null }
    if (sessionAgentSwitchTimer) { clearTimeout(sessionAgentSwitchTimer); sessionAgentSwitchTimer = null }
    loadHistory(true, true)
  }
})

const cleanups: (() => void)[] = []

onMounted(() => {
	if (archivedView.value) void openArchived()
	void refreshProjects()
  void hydrateNavigationPreview()
  window.addEventListener('focus', refreshTeamBinding)
  cleanups.push(() => window.removeEventListener('focus', refreshTeamBinding))
  const onVisible = () => {
    if (!document.hidden && connected.value) {
      confirmedBinding.value = ''
      freshSessionIds.value.delete(sessionId.value)
      send({type:'list_sessions'})
      requestSessionMeta()
    }
  }
  document.addEventListener('visibilitychange', onVisible)
  cleanups.push(() => document.removeEventListener('visibilitychange', onVisible))
  document.addEventListener('visibilitychange', saveReadingPositionOnHide)
  cleanups.push(() => document.removeEventListener('visibilitychange', saveReadingPositionOnHide))
  cleanups.push(personalReadCache.onInvalidate(() => {
    const wasResuming = !!pendingResume
    pendingResume = undefined; warmPages = undefined; pageCapture = undefined; latestCapture = undefined; clearLiveText()
    recentViews.clear(); openToolGroups.value = Object.create(null); previewOwner = undefined; cachedReadingAnchor = undefined
    cachedSessions.value = []; cachedHosts.value = {}; cachedOrganization.value = null; cachedHistory.value = []
    historyCacheRequest++
    if (!personalReadCache.ticket().scope) {
      cancelSwitchRequest()
      invalidateConnectionFacts()
      cancelReceiptLookup()
      recoveredReceipts.value = {}
      receiptEvidence.clear()
      for (const id of localSends.keys()) clearAckTimeout(id)
      localSends.clear()
      resetLatest()
      cachePrivacyBlocked.value = true; navigationRequest++
      messages.value = []; subagentMessages.value = {}; allSessions.value = []; projects.value = []; sidebarBuckets.value = {}; daemons.value = {}
      messageInput.value = ''; historyCacheReady.value = false; statusReady.value = false; runtimeSnapshotReady.value = false
    } else if (wasResuming) loadHistory(false)
  }))
	  for(const event of ['approval_request','question_request','approval_resolved','question_resolved','attention_changed','turn_status','tool_result','agent_file_change']){
    cleanups.push(onEvent(event,(ev:any)=>{if(!ev.session_id||ev.session_id===sessionId.value)progress.changed()}))
  }
  cleanups.push(onEvent('session_read_changed',(ev:any)=>{if(ev.session_id===sessionId.value)void continuity.status()}))
  cleanups.push(onEvent('session_watch_changed',()=>{void watchStatus();if(findScope.value==='watched')void findSessions()}))
  cleanups.push(onEvent('session_organization_changed', () => {
    void personalReadCache.evict('navigation')
    cachedOrganization.value = null
		void refreshProjects()
		if (archivedView.value) void openArchived()
		send({ type: 'list_sessions' })
	}))
	cleanups.push(onEvent('session_discovered', (msg: any) => {
    if (msg.has_fork_origin && !msg.resync) void refreshTeamBinding()
    if (!msg.resync && isPersonalSidebarRow(msg) && !sidebarRowsById.value.has(msg.session_id)) {
      send({ type: 'list_sessions' })
    }
    applyLiveControlFields(msg)
    void refreshProjects()
  }))
	cleanups.push(onEvent('session_created', (msg: any) => {
    if (msg.has_fork_origin && !msg.resync) void refreshTeamBinding()
    void refreshProjects()
  }))
	cleanups.push(onEvent('connection_restored', () => {
    invalidateConnectionFacts()
    if (accessDenied.value) verifySessionAccess()
    skillMentionCatalogConfirmed.value = false
    void refreshTeamBinding()
    rememberRecentView()
		void refreshProjects()
		send({ type: 'list_sessions' })
		send({ type: 'list_daemons' })
    replayStatusResolved = false
    if (!autoScroll.value && latestCursor.value !== undefined && !isLoading.value && !isLoadingBackward.value) {
      // Keep the visible historical DOM and load only the gap since its newest
      // cursor. A fresh session_list supplies the current lifecycle and access.
      refreshLatestMessages()
      void recoverSendReceipts()
      requestSessionMeta()
      retryTaskSnapshot()
      if (!stoppedAt.value) {
        send({ type: 'list_commands', session_id: sessionId.value })
        requestInvocations()
      }
    } else {
      sessionSwitching = true
      runtimeSnapshotReady.value = false
      status.value = 'unknown'
      statusReady.value = false
      awaitingStart.value = false
      discardTurnTimer()
      loadHistory()
    }
		if(!isFileSession.value)void refreshSessionDocuments()
	}))

	cleanups.push(onEvent('session_files_changed', (msg:any)=>{
    if(msg.session_id===sessionId.value)sessionFiles.changed(msg.file_id)
  }))
  cleanups.push(onEvent('session_documents_changed', (msg: any) => {
		sessionDocumentState.notify(msg)
	}))

	cleanups.push(onEvent('session_list', (msg: any) => {
    // One socket also serves host-specific pages. Only the global list is a complete personal snapshot.
    if (msg.daemon_id || !Array.isArray(msg.sessions) || cachePrivacyBlocked.value) return
    sidebarSnapshotFresh.value = true
    navigationFresh.value = true; cachedSessions.value = []
    allSessions.value = (msg.sessions || []).filter((row: any) => !deniedSessions.value.has(row.session_id)).map(mergePendingControl)
    freshSessionIds.value = new Set(allSessions.value.map(row => row.session_id))
    if (freshSessionIds.value.has(sessionId.value)) lastSessionSync.value = new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})
    void personalReadCache.write('sessions', navigationSessions(allSessions.value))
    if (!accessDenied.value && sessionId.value !== 'default' && !allSessions.value.some((s:any) => s.session_id === sessionId.value)) {
      const requested = sessionId.value, generation = controlGeneration, context = loadKey.value
      void readPersonalSessionSummary(requested).then(summary => {
        if (context !== loadKey.value || generation !== controlGeneration || accessDenied.value || cachePrivacyBlocked.value) return
        if (sessionId.value === summary.session_id && !allSessions.value.some((s:any) => s.session_id === summary.session_id)) {
          allSessions.value.push(mergePendingControl(summary))
          freshSessionIds.value.add(summary.session_id)
        }
      }).catch(error => {
        if (context === loadKey.value && requested === sessionId.value && generation === controlGeneration
          && !currentSession.value && [403, 404].includes(error?.status)) denySessionAccess()
      })
    }
    // P1a: populate childrenToken from current session's children
    const cur = msg.sessions?.find((s: any) => s.session_id === sessionId.value)
    if (cur && !replayStatusResolved) applySessionRuntime(cur)
    // The relay persists the model with the session. Use it immediately as a
    // fallback while the daemon's authoritative get_session_meta response is
    // still in flight (or unavailable for an offline terminal session).
    if (cur?.model && !currentModel.value) currentModel.value = cur.model
    if (cur?.active_agent && !currentOpenCodeAgent.value) currentOpenCodeAgent.value = cur.active_agent
    if (cur?.children) {
      for (const c of cur.children) {
        childrenToken.value[c.agentId] = { tokenIn: c.tokenIn || 0, tokenOut: c.tokenOut || 0, tokenCache: c.tokenCache || 0, tokenCacheCreate: c.tokenCacheCreate || 0 }
      }
      // sync subagent messages with fresh authoritative totals from session_list
      for (const m of messages.value as any[]) {
        if (m.type === 'subagent' && m.tool && childrenToken.value[m.tool]) {
          m.tokenUsage = { ...childrenToken.value[m.tool] }
        }
      }
      // P2: sync child titles into subagent placeholder messages
      for (const c of cur.children) {
        const m: any = messages.value.find((x: any) => x.type === 'subagent' && x.tool === c.agentId)
        if (m && c.title) m.title = c.title
      }
    }
    // default 哨兵 → 自动落到首个会话（避免停在空白的 default 占位）：
    //   - 带 host query（从主机t('dashboard.view_all')跳来）：该主机的首个会话
    //   - 无 host query（sidebar 直接进入会话模块）：整个列表的首个会话
    // 落定后 daemonName 按当前 sessionId 解析，session-panel-header 与 chat-toolbar
    // 都会显示这个会话所属的主机名。
    if (sessionId.value === 'default') {
      resolveDefaultSession()
    }
  }))
  // session_created: 新建会话到达时立即加入左侧列表（乐观插入），并补刷一次
  // 权威 list_sessions 拿完整字段。relay 的 session_created 只发给 origin client
  // 且早于 DB upsert 落库，挂载时的初次 list_sessions 拿不到新会话，必须靠事件补齐。
  cleanups.push(onEvent('session_created', (msg: any) => {
    const sid = msg.session_id
    if (!sid) return
    if (!allSessions.value.find((s: any) => s.session_id === sid)) {
      allSessions.value.unshift({
        session_id: sid,
        status: 'running',
        agent: msg.agent_type || msg.agent || '',
        source: 'daemon',
        title: msg.title || '',
        cwd: '',
        daemon_id: msg.daemon_id || '',
        hostname: msg.hostname || '',
        created_at: new Date().toISOString(),
        last_activity_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        subagent_count: 0,
        pinned: false,
        daemon_online: true,
        control_mode: msg.control_mode,
        capabilities: Array.isArray(msg.capabilities) ? msg.capabilities : undefined,
      })
    }
    // session_created carries the daemon-resolved model (for the /model command).
    if (sid === sessionId.value && msg.model) currentModel.value = msg.model
    send({ type: 'list_sessions' })
  }))
  cleanups.push(onEvent('daemon_list', (msg: any) => {
    const map: Record<string, any> = {}
    for (const d of (msg.daemons || [])) {
      // Relay snapshots expose daemon_online, while live updates use status.
      // Normalize here so host filters do not mistake a missing online field
      // for an offline host. Keep explicit false authoritative over fallbacks.
      map[d.daemon_id] = {
        ...d,
        online: d.daemon_online ?? d.online ?? (typeof d.status === 'string' ? d.status === 'online' : undefined),
      }
    }
    freshHostIds.value = new Set(Object.keys(map).filter(id => typeof map[id].online === 'boolean'))
    hostsFresh = true
    const host = currentHostId.value
    if (typeof map[host]?.online === 'boolean') applyCatalogHostStatus(host, map[host].online, daemons.value[host]?.online)
    daemons.value = map
    cachedHosts.value = {}
    void personalReadCache.write('hosts', Object.fromEntries(Object.entries(map).map(([id, host]) => [id, { hostname: host.hostname, daemon_alias: host.daemon_alias, online: false }])))
  }))
  cleanups.push(onEvent('daemon_status', (msg: any) => {
    if (!msg.daemon_id) return
    if (msg.status === 'unregistered' && msg.daemon_id === currentSession.value?.daemon_id) {
      // A new registration with the same display name is a different route.
      denySessionAccess()
      return
    }
    setDaemonConnectivity(msg.daemon_id, msg.status === 'online', msg)
  }))
  for (const type of ['computer_use_report', 'session_created', 'session_create_failed', 'error']) {
    cleanups.push(onEvent(type, cuDiagnostics.receive))
  }
  cleanups.push(onEvent('invocation_result',handleInvocationResult))
  cleanups.push(onEvent('session_created',(msg:any)=>{if(msg.request_id===invocationCreateRequest&&msg.session_id){invocationCreateRequest='';router.push('/session/'+msg.session_id)}}))
  cleanups.push(onEvent('session_create_failed',(msg:any)=>{if(msg.request_id===invocationCreateRequest){invocationError.value=msg.error||msg.reason;invocationCreateRequest=''}}))
  cleanups.push(onEvent('command_list', (msg: any) => {
    if (msg.session_id !== sessionId.value) return // discard stale responses from other sessions
    if(!invocationEnabled.value) commandsCache.value = msg.commands || []
  }))
  cleanups.push(onEvent('message_queue_state', receiveQueue))
  cleanups.push(onEvent('session_agent_list', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    sessionAgents.value = normalizeSessionAgents(msg.agents)
    sessionAgentsLoading.value = false
    sessionAgentError.value = ''
    if (sessionAgentListTimer) { clearTimeout(sessionAgentListTimer); sessionAgentListTimer = null }
  }))
  cleanups.push(onEvent('session_agent_changed', (msg: any) => {
    if (msg.session_id !== sessionId.value || !msg.current_agent) return
    currentOpenCodeAgent.value = msg.current_agent
    sessionAgentSubmitting.value = false
    sessionAgentError.value = ''
    if (sessionAgentSwitchTimer) { clearTimeout(sessionAgentSwitchTimer); sessionAgentSwitchTimer = null }
    const session = allSessions.value.find((item: any) => item.session_id === sessionId.value)
    if (session) session.active_agent = msg.current_agent
  }))
  cleanups.push(onEvent('command_receipt', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))
  // session_meta: authoritative model name, in response to get_session_meta.
  // (session_created also carries model as an optimistic early fill below.)
  cleanups.push(onEvent('session_meta', (msg: any) => {
    if (!applyLiveControlFields(msg)) return
    if (msg.session_id !== sessionId.value) return
    if (accessDenied.value || cachePrivacyBlocked.value) return
    if (metaRequestId && msg.request_id===metaRequestId && metaGeneration===controlGeneration &&
        metaScope && metaScope===receiptScope.value && !personalTeamBinding.value && connected.value) {
      const instance=msg.recovery_instance,turn=msg.recovery_turn
      executionEvidence.value=msg
      if(typeof instance==='string' && instance && typeof turn==='string' && turn &&
          msg.control_mode==='managed' && !msg.resync) {
        lastExecution.value={instance,turn}
      }
      checkFailed.value=false
    }
    if (typeof msg.model === 'string') currentModel.value = msg.model
    if (typeof msg.effort === 'string') currentEffort.value = msg.effort
    if (Array.isArray(msg.models)) dshModels.value = msg.models
    if (typeof msg.current_agent === 'string') currentOpenCodeAgent.value = msg.current_agent
    if (msg.permission !== undefined) {
      currentPermission.value = msg.permission
      pendingPermission.value = undefined
      if (permissionTimer) { clearTimeout(permissionTimer); permissionTimer = null }
    }
    if (typeof msg.permission_mutable === 'boolean') permissionMutable.value = msg.permission_mutable
    if (Array.isArray(msg.permission_mutable_modes)) permissionMutableModes.value = msg.permission_mutable_modes
    if (showSessionAgentPicker.value && sessionAgents.value.length === 0) requestSessionAgents()
  }))

  // session_model_changed: the daemon detected a /model switch mid-session
  // (from the next assistant message's model field). Refresh the badge live.
  cleanups.push(onEvent('session_model_changed', (msg: any) => {
    if (msg.session_id !== sessionId.value || accessDenied.value || cachePrivacyBlocked.value) return
    if (msg.resync === true || msg.payload?.resync === true) {
      processImmediateLiveEvent(msg, { scroll: true })
      return
    }
    if (typeof msg.effort === 'string') currentEffort.value = msg.effort
    if (currentSessionAgent.value === 'dsh' && msg.request_id === dshSettingsPending.value) dshSettingsPending.value = ''
    if (msg.model) currentModel.value = msg.model
    processImmediateLiveEvent(msg, { scroll: true })
  }))

  cleanups.push(onEvent('replay_resume_accepted', (msg: any) => {
    const resume = pendingResume
    if (!resume || resume.accepted || msg.session_id !== sessionId.value || msg.req_id !== replayReqId.value ||
        accessDenied.value || cachePrivacyBlocked.value || !personalReadCache.canShowMemoryPreview(resume.ticket)) return
    resume.accepted = true
    warmPages = resume.history.pages.slice()
    const timeline = resume.timeline
    const transfer = timeline && !messages.value.length && !timelineDirty
    if (transfer) {
      // Ownership moves back to the active session only after server verification.
      // Clear the saved pointer before applying any deltas to these mutable reducers.
      const saved = recentViews.get(msg.session_id)
      if (saved) saved.timeline = undefined
      contentStreams = timeline.streams
      pendingToolResults = timeline.pendingTools
      fileChangeReducer = timeline.files
      messages.value = timeline.rows
    } else {
      const context = replaySessionTrustContext()
      for (const page of warmPages) progressiveReplayEvents.append(context, page.events)
      for (const event of progressiveReplayEvents.takeFinal(context)) processEvent(event, messages.value, undefined, true)
    }
    for (const row of sourceMessages.value) loadedHistoryIDs.add(String(row.id))
    loadedMinId.value = warmPages[0].proof.first
    // Stage only. Forward history may contain the prompt for a retained
    // fragment. Applying the fragment now could put the reply before its prompt.
    for (const { event } of resume.text ?? []) rememberLiveText(event, event.type)
    if (!transfer) resume.timeline = undefined
  }))
  cleanups.push(onEvent('replay_batch', (msg: any) => {
    if (msg.session_id !== sessionId.value || accessDenied.value) return
    if (latestRequest.value !== null && msg.req_id === latestRequest.value) {
      if (Array.isArray(msg.events)) latestCapture?.append(msg.events)
      latestEvents.append(replaySessionTrustContext(), Array.isArray(msg.events) ? msg.events : [])
      return
    }
    if (accessDenied.value || (msg.req_id !== undefined && msg.req_id !== replayReqId.value)) return // D4: stale batch
    const isBackward = msg.direction === 'backward'
    // Relay sends every replay batch in id ASC order. Keeping this order across
    // batch boundaries lets stream assemblers receive chunk zero before later chunks.
    if (pendingResume && !pendingResume.accepted) return
    const evts = Array.isArray(msg.events) ? msg.events : []
    pageCapture?.append(evts)
    if (pendingResume) for (const event of evts) {
      const key = overlapKey(event)
      if (key) pendingResume.overlap.add(key)
    }
    if (isLoadingBackward.value && isBackward) {
      olderReplayEvents.append(replaySessionTrustContext(), evts)
    } else {
      // Initial backward page and forward replay can render progressively.
      const replayContext = replaySessionTrustContext()
      progressiveReplayEvents.append(replayContext, evts)
      const previousIDs = new Set(sourceMessages.value.map(message => message.id))
      for (const evt of progressiveReplayEvents.takeReady(replayContext)) processEvent(evt, messages.value, undefined, true)
      for (const message of sourceMessages.value) if (!previousIDs.has(message.id)) loadedHistoryIDs.add(String(message.id))
      if (!cachedHistory.value.length) nextTick(() => { if (autoScroll.value) scrollToBottom() })
    }
  }))
  cleanups.push(onEvent('task_snapshot', (msg: any) => {
    if (msg.session_id !== sessionId.value || msg.req_id !== taskSnapshotReqId || focusedSubAgentId.value) return
    clearTaskSnapshotTimer()
    if (!['partial', 'complete'].includes(msg.status) || !Array.isArray(msg.events)) {
      taskSnapshotError.value = true
      return
    }
    taskSnapshotError.value = false
    if (msg.status === 'partial') armTaskSnapshotDeadline()
    for (const event of msg.events) {
      if (event.session_id && event.session_id !== sessionId.value) continue
      if (event.agent_id || event.payload?.agent_id) continue
      if (event.type === 'agent_plan' || event.type === 'agent_todo') {
        acceptAgentPlan({ ...event, session_id: sessionId.value })
      }
    }
  }))
  cleanups.push(onEvent('replay_end', async (msg: any) => {
    if (msg.session_id !== sessionId.value || accessDenied.value) return
    if (latestRequest.value !== null && msg.req_id === latestRequest.value) {
      const next = normalizeReplayCursor(msg.newest_seq ?? msg.last_seq) ?? 0
      if (msg.error && applySessionAccessError(msg)) return
      if (msg.error || (msg.has_more && next <= (latestCursor.value ?? 0))) {
        finishLatest(msg.error === 'history_unavailable' ? 'session.history_busy' : 'session.history_read_failed')
        return
      }
      flushLiveContent()
      for (const event of latestEvents.takeFinal(replaySessionTrustContext())) {
        const key = overlapKey(event)
        if (key && liveOverlap.delete(key)) { forgetLiveText(event); continue }
        if (key) replayOverlap.add(key)
        latestHadUpdates = true
        processEvent(event, messages.value, undefined, true)
      }
      if (next > (latestCursor.value ?? 0)) warmPages = extendWarmPages(warmPages, latestCapture?.finish(msg.history_window), false)
      latestCursor.value = Math.max(latestCursor.value ?? 0, next)
      if (autoScroll.value) nextTick(() => { if (autoScroll.value) scrollToBottom() })
      if (!historyCacheReady.value) {
        // Manual refresh can finish while older pages are still locating the reading anchor.
        latestHadUpdates ||= cachedHistory.value.length > 0
        publishHistoryPreview()
      }
      if (msg.has_more) requestLatestPage()
      else {
        saveHistoryPreview()
        finishLatest(latestHadUpdates ? 'session.latest_synced' : 'session.latest_current')
      }
      return
    }
    if (accessDenied.value || (msg.req_id !== undefined && msg.req_id !== replayReqId.value)) return
    if (historyPageTimer) clearTimeout(historyPageTimer)
    const resume = pendingResume
    if (msg.error && applySessionAccessError(msg)) return
    if (resume && (msg.history_reset_required || (!msg.error && !resume.accepted) || !personalReadCache.canShowMemoryPreview(resume.ticket))) {
      recentViews.delete(sessionId.value)
      if (msg.history_reset_required) { switchStats.reset++; void personalReadCache.discardHistory(historyCacheName()) }
      loadHistory(false)
      return
    }
    const moreNewer = !!resume && msg.has_more === true
    if (resume) {
      msg = { ...msg, last_seq: resume.history.pages[0].proof.first, has_more: resume.history.hasMore }
    }
    if (!msg.error && (!resume || msg.history_window || msg.count !== 0)) {
      const older = isLoadingBackward.value
      if (!older || warmPages?.[0]?.proof.first === loadedMinId.value) {
        warmPages = extendWarmPages(warmPages, pageCapture?.finish(msg.history_window), older)
      }
    }
    pageCapture = undefined
    if (msg.req_id === taskSnapshotReqId) {
      if (msg.task_snapshot_status === 'pending') armTaskSnapshotDeadline()
      else if (msg.task_snapshot_status === 'error') taskSnapshotError.value = true
    }
    if (msg.error) {
      pendingResume = undefined
      warmPages = undefined
      resetReplayTrustBuffers()
      finishHistoryViewportFill(historyViewportFill.mode, isLoadingBackward.value)
      historyReadFailed.value = true
      historyFeedback.value = t(msg.error === 'history_unavailable' ? 'session.history_busy' : 'session.history_read_failed')
      return
    }
    // Give an authorized disk preview a short chance to supply the reading
    // anchor. History already arrives progressively and remains readable.
    if (historyPreviewRead && !historyCacheReady.value && !isLoadingBackward.value && personalReadCache.ticket().scope) {
      const context = loadKey.value
      const request = replayReqId.value
      let timeout: ReturnType<typeof setTimeout> | undefined
      await Promise.race([historyPreviewRead, new Promise<void>(resolve => { timeout = setTimeout(resolve, 120) })])
      if (timeout) clearTimeout(timeout)
      if (context !== loadKey.value || request !== replayReqId.value || cachePrivacyBlocked.value) return
    }
    const previousIDs = new Set(sourceMessages.value.map(message => message.id))
    if (!isLoadingBackward.value && (msg.newest_seq === 0 || normalizeReplayCursor(msg.newest_seq) !== undefined)) {
      latestCursor.value = Number(msg.newest_seq)
    }
    const wasLoadingBackward = isLoadingBackward.value
    const replayContext = replaySessionTrustContext()
    if (wasLoadingBackward) {
      prependOlderReplayEvents(olderReplayEvents.takeFinal(replayContext))
    } else {
      for (const evt of progressiveReplayEvents.takeFinal(replayContext)) processEvent(evt, messages.value, undefined, true)
      nextTick(() => { if (autoScroll.value) scrollToBottom() })
    }
    if (resume) {
      liveContentBatcher.flushNow()
      pendingResume = undefined
      // Historical events retire matched fragments as they are reduced. Feed
      // only the remaining pieces through the same ordered stream assembler.
      for (const { event } of [...liveText.values()]) processEvent(event)
      if (!resume.timeline) restoreTextNodeKeys()
      for (const event of resume.live) {
        const key = overlapKey(event)
        if (!key || !resume.overlap.delete(key)) processEvent(event)
        else liveOverlap.delete(key)
      }
      for (const key of resume.overlap) replayOverlap.add(key)
    }
    for (const message of sourceMessages.value) if (!previousIDs.has(message.id)) loadedHistoryIDs.add(String(message.id))
    if (!wasLoadingBackward) {
      void recoverSendReceipts()
      // Unacknowledged/failed local sends follow the replayed history. A later
      // canonical echo still reconciles them by request identity.
      for (const message of [...replayLocalMessages]) settleReplayLocalMessage(message, messages.value, false)
    }
    // At the live edge the newest readable page can replace the preview now.
    // A saved reading anchor may still need an older page before handover.
    if (resume?.timeline && cachedHistory.value.length) {
      publishHistoryPreview()
    } else if (cachedHistory.value.length && !cachedReadingAnchor && autoScroll.value &&
        sourceMessages.value.some(row => loadedHistoryIDs.has(String(row.id)) &&
          (row.type === 'agent_text' || row.type === 'user_text') && row.content)) {
      publishHistoryPreview()
    }
    if (isMobile.value && renderMessages.value.length) isLoading.value = false
    if (msg.has_more !== undefined) hasMore.value = !!msg.has_more
    // backward: last_seq is the oldest id of the returned page → next page cursor
    const replayCursor = normalizeReplayCursor(msg.last_seq)
    if (replayCursor !== undefined && (!loadedMinId.value || replayCursor < loadedMinId.value)) {
      loadedMinId.value = replayCursor
    }
    // Session switch complete: ungate the timer watch. If the target session is
    // executing, resume timing from the recovered turn start (last executing
    // session_status's turn_started_at) so elapsed isn't reset to zero.
    // Skipped in focused-sub-agent mode: status/timer reflect the parent session
    // and don't apply to a read-only sub-agent replay.
    if (sessionSwitching) {
      if (focusedSubAgentId.value) {
        // Focused sub-agent: no turn timer; status is the sub-agent's own
        // (from session_list children[]), not the parent's.
        status.value = focusedSubAgentInfo.value?.status || 'completed'
        statusReady.value = true
        resumeStartAt = null
      } else {
        const meta = allSessions.value.find((s: any) => s.session_id === sessionId.value)
        const hasReplayStatus = typeof msg.status === 'string' && msg.status.length > 0
        const nextStatus = hasReplayStatus
          ? msg.status
          : (sessionRuntimeStatus(meta) || (statusReady.value ? status.value : ''))
        replayStatusResolved = hasReplayStatus
        status.value = nextStatus || 'unknown'
        statusReady.value = !!nextStatus
        const turnStartedAt = Object.prototype.hasOwnProperty.call(msg, 'turn_started_at')
          ? msg.turn_started_at
          : meta?.turn_started_at
        resumeStartAt = isInProgressStatus(nextStatus) ? parseTurnStart(turnStartedAt) : null
        if (statusReady.value && isInProgressStatus(nextStatus) && resumeStartAt !== null && !isDisconnected.value) {
          startTurnTimer(resumeStartAt)
        }
        resumeStartAt = null
      }
      sessionSwitching = false
      runtimeSnapshotReady.value = true
    }
    reconcileVisibleUnresolvedTools(status.value)
    if (!resume || msg.count !== 0 || resume.live.length) saveHistoryPreview()
    if (hasMore.value) void settleHistoryReplayPage(msg)
    else finishHistoryViewportFill(historyViewportFill.mode, true)
    if (moreNewer) refreshLatestMessages()
  }))

  cleanups.push(onEvent('user_message_ack', (msg: any) => {
    const local = localSendForEvent(msg)
    if (!local || local.message.deliveryStatus !== 'pending') return
    local.message.deliveryStatus = mergeReceipt(local.message.deliveryStatus,{...msg,type:'user_message_ack'})
    // Keep waiting for the native receipt or a correlated history echo.
  }))
  cleanups.push(onEvent('user_message_nack', (msg: any) => {
    const id = msg.msg_id || msg.request_id
    if (id && finishNativeCommand(id, msg.reason || '调用被拒绝')) return
    const local = localSendForEvent(msg)
    if (!local) return
    if (['timeout','dispatch_failed'].includes(msg.reason) || (!msg.msg_id && msg.reason !== 'collaboration_session_requires_team_dispatch')) markSendUnconfirmed(local.message.__msg_id)
    else applySendReceipt({...msg,status:'rejected'})
  }))
  cleanups.push(onEvent('user_message_receipt', (msg: any) => {
    if (msg.session_id === sessionId.value && finishNativeCommand(msg.msg_id, msg.status === 'accepted' ? '' : (msg.reason || '调用失败'))) return
    applySendReceipt(msg)
  }))

  cleanups.push(onEvent('user_text', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))

  cleanups.push(onEvent('agent_text', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    enqueueLiveContent(msg)
  }))

  cleanups.push(onEvent('agent_plan', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg)
  }))

  for (const eventType of ['agent_reasoning', 'agent_retry', 'agent_compaction', 'agent_file_change', ...openCodeStructuredTypes]) {
    cleanups.push(onEvent(eventType, (msg: any) => {
      if (msg.session_id !== sessionId.value) return
      if (isBatchableLiveContent(msg)) {
        enqueueLiveContent(msg)
        return
      }
      processImmediateLiveEvent(msg, { scroll: true })
    }))
  }

  cleanups.push(onEvent('tool_call', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
    // Arm timeout guard: if no tool_result arrives in time, the card flips to
    // 'timeout' instead of spinning forever (claude died / PTY disconnected).
    const callId = msg.call_id || msg.payload?.call_id
    if (callId) armToolTimeout(callId)
  }))

  cleanups.push(onEvent('tool_result', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    if (isBatchableLiveContent(msg)) {
      enqueueLiveContent(msg)
      return
    }
    processImmediateLiveEvent(msg)
    const callId = msg.call_id || msg.payload?.call_id
    if (callId) clearToolTimeout(callId)
  }))

  // Tool-use approval + PTY selection cards. These render via processEvent (the
  // replay path already does), but without a live handler the daemon's live
  // events were dropped — the card only appeared after a refresh (replay). Wire
  // them so they show in real time, matching the iOS app's single-dispatch path.
  cleanups.push(onEvent('approval_request', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))
  cleanups.push(onEvent('approval_resolved', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg)
  }))
  cleanups.push(onEvent('question_request', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))
  cleanups.push(onEvent('question_resolved', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg)
  }))
  cleanups.push(onEvent('mcp_elicitation_request', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))
  cleanups.push(onEvent('mcp_elicitation_resolved', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg)
  }))
  cleanups.push(onEvent('interaction_result', (msg: any) => {
    if (msg.session_id !== sessionId.value || !msg.request_id) return
    const card = messages.value.find(m=>m.request_id===msg.request_id && m.interaction_attempt_id)
    if (msg.interaction_attempt_id && card && msg.interaction_attempt_id !== card.interaction_attempt_id) return
    processImmediateLiveEvent(msg)
  }))
  cleanups.push(onEvent('interactive_resolved', (msg: any) => {
    if (msg.session_id === sessionId.value) processImmediateLiveEvent(msg)
  }))
  cleanups.push(onEvent('interactive_prompt', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))

  cleanups.push(onEvent('session_interrupt_receipt', (msg:any) => {
    const record = stopRecord.value
    if (!record || record.generation !== controlGeneration || msg.session_id !== sessionId.value ||
      msg.request_id !== record.request || msg.expected_turn_id !== record.target || msg.status !== 'forwarded') return
    if (record.pending) record.outcome = 'session.stop_waiting'
    if (!observeStopVersion(msg.queue_version)) return
    if (msg.queue_hold === 'empty') record.hold = 'session.stop_empty'
    if (['held','already_held'].includes(msg.queue_hold) && Number.isSafeInteger(msg.remaining)) {
      record.hold = 'session.stop_held'
      record.remaining = msg.remaining
    }
    refreshQueue()
  }))
  cleanups.push(onEvent('turn_status', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))

  // Keep future/unclassified events visible, while avoiding the duplicate work
  // a catch-all listener would otherwise perform for named handlers.
  cleanups.push(onEvent((msg: any) => {
    const type = msg.type || msg.event_type || ''
    if (!type || msg.session_id !== sessionId.value || explicitlyRoutedLiveEventTypes.has(type)) return
    processImmediateLiveEvent(msg, { scroll: true })
  }))

  cleanups.push(onEvent('subagent_discovered', (msg: any) => {
    if (msg.session_id !== sessionId.value) return
    flushLiveContent()
    // P2: initialise subagent message bucket so the fold group can render even empty
    const aid = msg.agent_id || 'Agent'
    subagentMessages.value[aid] = subagentMessages.value[aid] || []
    messages.value.push({ id: nextId('sa'), type: 'subagent', tool: aid, input: msg.subagent_desc, status: 'completed', expanded: true, outputExpanded: false })
  }))

  // P2: live subagent_title_update — update fold group header with resolved title
  cleanups.push(onEvent('subagent_title_update', (msg: any) => {
    if (msg.session_id !== sessionId.value || !msg.agent_id) return
    const m: any = messages.value.find((x: any) => x.type === 'subagent' && x.tool === msg.agent_id)
    if (m && msg.title) m.title = msg.title
  }))

  // P1a: incremental subagent_usage — accumulate into childrenToken + sync subagent message
  cleanups.push(onEvent('subagent_usage', (msg: any) => {
    if (msg.session_id !== sessionId.value || !msg.agent_id) return
    const u = msg.usage || {}
    childrenToken.value[msg.agent_id] = {
      tokenIn: (childrenToken.value[msg.agent_id]?.tokenIn || 0) + (u.input_tokens || 0),
      tokenOut: (childrenToken.value[msg.agent_id]?.tokenOut || 0) + (u.output_tokens || 0),
      tokenCache: (childrenToken.value[msg.agent_id]?.tokenCache || 0) + (u.cache_read_tokens || 0),
      tokenCacheCreate: (childrenToken.value[msg.agent_id]?.tokenCacheCreate || 0) + (u.cache_create_tokens || 0),
    }
    // Sync to the matching subagent message so ToolCallCard re-renders
    const m: any = messages.value.find((x: any) => x.type === 'subagent' && x.tool === msg.agent_id)
    if (m) m.tokenUsage = { ...childrenToken.value[msg.agent_id] }
  }))

  cleanups.push(onEvent('session_sync_stopped', (msg:any) => {
    for (const row of [...allSessions.value,...Object.values(sidebarBuckets.value).flat()]) {
      if(row.session_id===msg.session_id) Object.assign(row,{sync_stopped_at:msg.sync_stopped_at,exit_reason:'sync_stopped',
        status:'completed',statusEffective:'completed',control_mode:'legacy_read_only',capabilities:[]})
    }
    if (msg.session_id===sessionId.value) status.value='completed'
  }))
  cleanups.push(onEvent('session_status', (msg: any) => {
    const related = forkRelations.value.find(link => link.session_id === msg.session_id)
    if (related && msg.status && !msg.resync) related.status = msg.status
    const ls = allSessions.value.find((x: any) => x.session_id === msg.session_id)
    // Relays predating the lifecycle split emitted disconnected as a synthetic
    // session_status. Treat it as a connectivity overlay and keep the last
    // lifecycle state intact.
    if (msg.status === 'disconnected') {
      const daemonId = msg.daemon_id || ls?.daemon_id
      if (daemonId) setDaemonConnectivity(daemonId, false)
      return
    }
    // Keep the session-list entry fresh: the switch-time correction (replay_end)
    // reads meta.statusEffective/status from allSessions, so a stale mount-time
    // snapshot would leave a just-finished session looking "running" after a
    // switch (timer stuck/from zero). Update it on every status event.
    const sourceActivityAt = msg.last_activity_at || msg.payload?.last_activity_at
    const lastActivityAt = sourceActivityAt || (msg.resync === true ? ls?.last_activity_at || '' : new Date().toISOString())
    if (ls && msg.resync !== true && msg.payload?.resync !== true) {
      ls.status = msg.status
      ls.statusEffective = msg.status
      if (lastActivityAt) ls.last_activity_at = lastActivityAt
    }
    if (msg.session_id === sessionId.value) {
      scheduleHistoryPreview()
      const wasTurnActive = isTurnActive.value
      if (!wasTurnActive && isInProgressStatus(msg.status)) {
        resumeStartAt = parseTurnStart(msg.turn_started_at || msg.payload?.turn_started_at) ?? Date.now()
      }
      status.value = msg.status
      statusReady.value = true
      if (wasTurnActive && !isTurnActive.value && lastActivityAt) lastTurnEndedAt.value = lastActivityAt
      reconcileVisibleUnresolvedTools(msg.status)
      if (msg.exit_reason) exitReason.value = msg.exit_reason
      if (msg.exited_at) exitedAt.value = msg.exited_at
    }
  }))

  cleanups.push(onEvent('permission_config_changed', (msg: any) => {
    if (msg.session_id !== sessionId.value || msg.resync === true || msg.payload?.resync === true) return
    currentPermission.value = msg.permission
    pendingPermission.value = undefined
    if (permissionTimer) { clearTimeout(permissionTimer); permissionTimer = null }
    permissionError.value = msg.permission_effective === 'next_turn' ? t('session.permission.next_turn') : ''
  }))

  // 兜底：URL 仍是 pending 时，session_id_changed 到达则替换为真实 ID 并重新 replay
  cleanups.push(onEvent('session_id_changed', (msg: any) => {
    if (msg.resync || msg.payload?.resync || !connected.value || !msg.session_id) return
    if (msg.old_session_id && msg.session_id) {
      const host = allSessions.value.find(row=>row.session_id===msg.old_session_id)?.daemon_id
      if ((host && msg.daemon_id && msg.daemon_id !== host)
          || (host && allSessions.value.some(row=>row.session_id===msg.session_id && row.daemon_id!==host))) return
      if (host && user.value?.id) {
        const targetScope = protectedScope(msg.session_id,host)
        void draftStore.move(protectedScope(msg.old_session_id,host),targetScope)
          .then(()=>{ if (targetScope===personalDraftId.value) reloadDraft() })
          .catch(()=>{ if (targetScope===personalDraftId.value) draftStatus.value='local' })
      }
      if (host && user.value?.id) moveReceipts(draftScope(getRelayOrigin() || location.origin,getRelayWs(),user.value.id,host,''),msg.old_session_id,msg.session_id)
      for (const local of localSends.values()) {
        if (local.session === msg.old_session_id) local.session = msg.session_id
      }
    }
    if (msg.old_session_id && msg.session_id && msg.old_session_id !== msg.session_id) {
      for (const id of [msg.old_session_id, msg.session_id]) {
        recentViews.delete(id)
        void personalReadCache.discardHistory(historyCacheName(id))
      }
      if (previewOwner?.session === msg.old_session_id) previewOwner = undefined
    }
    if (msg.old_session_id && msg.old_session_id === sessionId.value) {
      router.replace(`/session/${msg.session_id}`)
      // The route watcher owns the sole replay for the new id.
      messages.value = []
      resetReplayTrustBuffers()
      replayReqId.value++
    }
  }))

  cleanups.push(onEvent('error', (msg: any) => {
    if (msg.session_id === sessionId.value && msg.code === 'collaboration_session_requires_team_dispatch') {
      handleTeamBindingRejection()
      showSendFailure('session.team_dispatch_required')
    }
    if (msg.session_id && msg.session_id !== sessionId.value) return
    if (msg.operation === 'session_interrupt' && msg.request_id && msg.request_id !== stopRequestId.value) return
    if (msg.operation === 'get_session_meta' && msg.request_id && msg.request_id !== metaRequestId) return
    if (msg.operation === 'get_session_meta' && msg.request_id===metaRequestId) {
      checkFailed.value=true
      executionEvidence.value=undefined
    }
    if (['replay','replay_subagent'].includes(msg.operation) && msg.req_id != null
      && msg.req_id !== replayReqId.value && msg.req_id !== latestRequest.value) return
    if (msg.session_id === sessionId.value && applySessionAccessError(msg)) return
    if (msg.operation === 'get_tool_output') return // The open card owns retry and feedback.
    // 带可区分 code 的错误(来自 relay 路由层):停止操作的失败显示为按钮旁的
    // 临时提示,而非消息气泡 —— 避免把"daemon 重连中"这类可恢复状态写进消息流。
    const code = msg.code || msg.error
    if (msg.operation === 'session_interrupt' || (!msg.operation && (code === 'queue_hold_failed' ||
        (stopRequestId.value && ['daemon_unreachable', 'session_not_found'].includes(code))))) {
      if (!msg.operation && msg.request_id && msg.request_id !== stopRequestId.value) return
      const keys: Record<string, string> = {
        queue_hold_failed: 'session.stop_queue_failed',
        session_control_unavailable: 'session.stop_busy',
        interrupt_turn_changed: 'session.stop_changed',
        daemon_unreachable: 'session.stop_daemon_unreachable',
        session_not_found: 'session.stop_session_not_found',
      }
      if (stopRecord.value) {
        if (!stopRecord.value.pending || msg.request_id !== stopRecord.value.request) return
        if (code === 'queue_hold_failed') stopRecord.value.hold = ''
        if (['held','already_held'].includes(msg.queue_hold)) {
          stopRecord.value.hold = 'session.stop_held'
          stopRecord.value.remaining = queueItems.value.length
        }
        if (keys[code]) stopResult(keys[code])
        else stopUnknown()
        refreshQueue()
      } else stopUnconfirmed(keys[code])
      return
    }
    if (msg.operation === 'set_session_model' && msg.request_id === dshSettingsPending.value) { dshSettingsPending.value = ''; dshSettingsError.value = msg.error || t('session.dsh.failed'); requestSessionMeta(); return }
    if (msg.operation === 'user_message' && (msg.msg_id || msg.request_id)) {
      const local = localSendForEvent(msg)
      const message = local?.message ?? findMessageByCorrelation(eventCorrelation(msg))
      if (message) {
        if (msg.reason === 'execution_failed') {
          message.deliveryDetail = t('session.prompt_execution_failed')
          showSendFailure('session.prompt_execution_failed')
        } else if (local && msg.msg_id && msg.reason && !['timeout','dispatch_failed'].includes(msg.reason)) {
          applySendReceipt({...msg,status:'rejected'})
        } else markSendUnconfirmed(message.__msg_id)
        return
      }
    }
    if (['approval_response', 'question_response', 'question_reject', 'mcp_elicitation_response'].includes(msg.operation) && msg.request_id) {
      const type = msg.operation === 'approval_response' ? 'approval_request' : msg.operation === 'mcp_elicitation_response' ? 'mcp_elicitation_request' : 'question_request'
      const card = messages.value.find((item: any) => item.type === type && item.request_id === msg.request_id)
      if (card && card.status === 'pending') {
        if (type !== 'mcp_elicitation_request' && (!msg.interaction_attempt_id || msg.interaction_attempt_id !== card.interaction_attempt_id)) {
          card.resultUnknown = true
          card.error = t('interaction.check_result')
          return
        }
        clearInteractionSubmitting(msg.request_id)
        card.submitting = false
        card.error = msg.error || 'Request failed'
      }
      return
    }
    if (msg.operation === 'list_session_agents' || msg.operation === 'set_session_agent') {
      sessionAgentsLoading.value = false
      sessionAgentSubmitting.value = false
      sessionAgentError.value = msg.error || (msg.operation === 'list_session_agents' ? 'Agent list unavailable' : 'Agent switch failed')
      if (sessionAgentListTimer) { clearTimeout(sessionAgentListTimer); sessionAgentListTimer = null }
      if (sessionAgentSwitchTimer) { clearTimeout(sessionAgentSwitchTimer); sessionAgentSwitchTimer = null }
      return
    }
    if (pendingPermission.value) {
      pendingPermission.value = undefined
      if (permissionTimer) { clearTimeout(permissionTimer); permissionTimer = null }
      permissionError.value = msg.error || t('session.permission.failed')
      requestSessionMeta()
      return
    }
    if (code === 'queue_hold_failed') {
      showSendFailure('session.retry_queue_failed')
      return
    }
    if (code === 'session_control_unavailable' || code === 'daemon_unreachable' || code === 'session_not_found') {
      const key = code === 'session_control_unavailable' ? 'session.service_busy'
        : code === 'daemon_unreachable' ? 'session.stop_daemon_unreachable' : 'session.stop_session_not_found'
      showSendFailure(key)
      return
    }
    // Native assistant errors are durable events and must share the replay
    // path so live delivery and refresh use the same event-key deduplication.
    if (msg.event_id || msg.message_id || msg.payload?.event_id || msg.payload?.message_id) {
      processImmediateLiveEvent(msg)
    } else {
      messages.value.push({ id: nextId('e'), type: 'error', content: msg.error || t('dashboard.unknown_error') })
    }
  }))

  cleanups.push(onEvent('session_access_revoked', (msg: any) => {
    if (!msg.session_id) return
    if (msg.session_id !== sessionId.value) removeSessionDraft(msg.session_id)
    if (msg.session_id === sessionId.value) denySessionAccess()
    else {
      deniedSessions.value.add(msg.session_id)
      allSessions.value = allSessions.value.filter(row => row.session_id !== msg.session_id)
      cachedSessions.value = cachedSessions.value.filter(row => row.session_id !== msg.session_id)
      clearDraft(msg.session_id)
      recentViews.delete(msg.session_id)
      void personalReadCache.evict('navigation')
      void personalReadCache.remove('history:' + JSON.stringify([msg.session_id, '']))
    }
  }))
  cleanups.push(onEvent('session_deleted', (msg: any) => {
    deletedSessions.add(msg.session_id)
    deniedSessions.value.add(msg.session_id)
    if (msg.session_id === sessionId.value) denySessionAccess()
    else { removeSessionDraft(msg.session_id); clearDraft(msg.session_id) }
    recentViews.delete(msg.session_id)
    if (receiptScope.value) forgetReceipts(receiptScope.value, new Set(pendingReceiptIds(receiptScope.value, msg.session_id)))
    for (const [id, local] of localSends) {
      if (local.session !== msg.session_id) continue
      clearAckTimeout(id)
      localSends.delete(id)
    }
    if(msg.session_id===sessionId.value)sessionFiles.reset()
    sessionDocumentState.sessionDeleted(msg.session_id)
    void personalReadCache.remove('history:' + JSON.stringify([msg.session_id, '']))
    void personalReadCache.remove('sessions')
    cachedSessions.value = cachedSessions.value.filter(s => s.session_id !== msg.session_id)
    if (sessionId.value === msg.session_id) { cachedReadingAnchor = undefined; cachedHistory.value = []; historyCacheRequest++ }
    void refreshProjects()
    allSessions.value = allSessions.value.filter((s: any) => s.session_id !== msg.session_id)
    if (msg.session_id === sessionId.value) {
      resetLatest()
      liveContentBatcher.reset(liveContentContextKey.value)
      messages.value=[]
      const next = allSessions.value[0]
      if (next) router.push(`/session/${next.session_id}`)
      else router.push('/sessions')
    }
  }))

  cleanups.push(onEvent('session_pinned', (msg: any) => {
    const s = allSessions.value.find((x: any) => x.session_id === msg.session_id)
    if (s) (s as any).pinned = msg.pinned
  }))

  cleanups.push(onEvent('session_title_update', (msg: any) => {
    void personalReadCache.evict('navigation')
    cachedOrganization.value = null
    void refreshProjects()
    const s = allSessions.value.find((x: any) => x.session_id === msg.session_id)
    if (s) s.title = msg.title
  }))

  // Register every consumer before connecting and requesting replay. A fast
  // replay must never race ahead of its handlers, and auxiliary requests below
  // cannot prevent already-sent history from being consumed.
  connect()
  send({ type: 'list_sessions' })
  send({ type: 'list_daemons' })
  // Gate status and timer rendering until replay supplies the authoritative
  // runtime snapshot for the initial load.
  sessionSwitching = true
  loadHistory()
  void recoverSendReceipts()
  if(!isFileSession.value)void refreshSessionDocuments()
})

watch([sessionId, () => user.value?.id], ([id], _, cleanup) => {
  bindingGeneration++
  confirmedBinding.value = ''
  bindingCheck.value = undefined
  personalTeamBinding.value = null
  forkRelations.value = []
  if (id && id !== 'default' && !id.startsWith('pending-')) {
    if (accessDenied.value) verifySessionAccess()
    void refreshTeamBinding()
    const markSeen = () => {
      if (accessDenied.value || cachePrivacyBlocked.value || id !== sessionId.value) return
      void markSessionSeen(id).then(() => {
        const session = allSessions.value.find((s:any) => s.session_id === id)
        if (session) session.new_badge_pending = false
      }).catch(() => {})
    }
    const delay = switchDelay()
    if (delay) {
      const timer = setTimeout(markSeen, delay)
      cleanup(() => clearTimeout(timer))
    } else markSeen()
  }
}, { immediate: true })

// SessionActions handlers (optimistic local updates)
function onDeleted(_sessionId: string) { /* handled by session_deleted WS event */ }
function onPinned(sessionId: string, pinned: boolean) {
  const s = allSessions.value.find((x: any) => x.session_id === sessionId)
  if (s) (s as any).pinned = pinned
}

// Only an owner-scoped response may revoke access. Native errors and route
// failures (including session_not_found) describe an operation, not ownership.
function applySessionAccessError(msg: any): boolean {
  if (msg.resync || msg.event_id || msg.message_id || msg.payload?.event_id) return false
  if (['session_access_denied', 'session_access_revoked', 'access_revoked'].includes(msg.code)) {
    denySessionAccess()
    return true
  }
  if (msg.code || !['session not found or not owned', 'forbidden'].includes(msg.error)) return false
  // An older Relay also returned this on database timeouts. Discard the
  // unverified preview, but don't tombstone a session or erase the draft.
  recentViews.delete(sessionId.value)
  cachedReadingAnchor = undefined
  cachedHistory.value = []
  historyCacheRequest++
  historyCacheReady.value = false
  void personalReadCache.remove(historyCacheName())
  verifySessionAccess()
  return msg.type !== 'replay_end' && !msg.operation
}

function verifySessionAccess() {
  const id = sessionId.value, generation = bindingGeneration, context = loadKey.value
  if (verifyingAccess === generation || deletedSessions.has(id) || cachePrivacyBlocked.value) return
  const current = () => generation === bindingGeneration && context === loadKey.value
    && !cachePrivacyBlocked.value && !deletedSessions.has(id)
  // Do not reuse a request that predates the ambiguous failure or revocation.
  verifyingAccess = generation
  // An access failure must always start a new read, even with the same ID.
  pendingSummary=null
  void readPersonalSessionSummary(id).then(summary => {
    if (!current() || summary?.session_id !== id || !accessDenied.value) return
    deniedSessions.value.delete(id)
    forkRelations.value = Array.isArray(summary.fork_relations) ? summary.fork_relations : []
    send({ type: 'list_sessions' })
    loadHistory(false)
  }).catch(error => {
    if (current() && [403, 404].includes(error?.status)) denySessionAccess()
  }).finally(() => { if (verifyingAccess === generation) verifyingAccess = undefined })
}

function denySessionAccess() {
  switchStats.revoked++
  cancelSwitchRequest()
  removeSessionDraft(sessionId.value)
  cancelReceiptLookup()
  recoveredReceipts.value = {}
  receiptEvidence.clear()
  lastChecked.value = {}
  if (receiptScope.value) forgetReceipts(receiptScope.value,new Set(pendingReceiptIds(receiptScope.value,sessionId.value)))
  for (const [id,local] of localSends) if (local.session === sessionId.value) {
    clearAckTimeout(id)
    localSends.delete(id)
  }
  pendingResume = undefined; warmPages = undefined; pageCapture = undefined; latestCapture = undefined; clearLiveText()
  bindingGeneration++
  confirmedBinding.value = ''
  bindingCheck.value = undefined
  personalTeamBinding.value = null
  forkRelations.value = []
  deniedSessions.value.add(sessionId.value)
  allSessions.value = allSessions.value.filter(row => row.session_id !== sessionId.value)
  cachedSessions.value = cachedSessions.value.filter(row => row.session_id !== sessionId.value)
  void personalReadCache.evict('navigation')
  freshSessionIds.value.delete(sessionId.value)
  previewOwner = undefined
  pendingControl.value.delete(sessionId.value)
  clearDraft()
  recentViews.delete(sessionId.value)
  cachedReadingAnchor = undefined
  cachedHistory.value = []
  historyCacheRequest++
  messages.value = []
  subagentMessages.value = {}
  resetLatest()
  void personalReadCache.remove(historyCacheName())
}

function saveReadingPositionOnHide() {
  if (document.visibilityState === 'hidden') saveHistoryPreview()
  else void refreshTeamBinding()
}
onBeforeUnmount(() => { cancelSwitchRequest(); bindingGeneration++; rememberRecentView() })
onUnmounted(() => {
  finishCatalogRequest()
  cancelReceiptLookup()
  resetLatest()
  historyCacheRequest++; navigationRequest++
  if (historyCacheTimer) clearTimeout(historyCacheTimer)
  clearTaskSnapshotTimer()
  if (historyPageTimer) clearTimeout(historyPageTimer)
  clearTimeout(invocationTimer)
  for(const pending of nativeCommandMessages.values())clearTimeout(pending.timer)
  nativeCommandMessages.clear()
  clearHistorySlowTimer()
  if (historyViewportResizeTimer) clearTimeout(historyViewportResizeTimer)
  historyViewportResizeTimer = null
  historyViewportResizeObserver?.disconnect()
  historyViewportResizeObserver = null
  composerResizeObserver?.disconnect()
  composerResizeObserver = null
  sessionDocumentState.dispose()
  for (const fn of cleanups) fn()
  cleanups.length = 0
  liveContentBatcher.dispose()
  document.removeEventListener('click', closePermMenu)
  window.removeEventListener('keydown', onFileChangePanelKeydown)
  if (turnTimer) { clearInterval(turnTimer); turnTimer = null }
  clearStopRequest()
  if (stopErrorTimer) clearTimeout(stopErrorTimer)
  if (sessionAgentListTimer) { clearTimeout(sessionAgentListTimer); sessionAgentListTimer = null }
  if (sessionAgentSwitchTimer) { clearTimeout(sessionAgentSwitchTimer); sessionAgentSwitchTimer = null }
  clearAllToolTimeouts()
  for (const timer of interactionSubmitTimers.values()) clearTimeout(timer)
  interactionSubmitTimers.clear()
  for (const timer of pendingAckTimers.values()) clearTimeout(timer)
  pendingAckTimers.clear()
  interactionResolutions.clear()
  interruptPendingDraft.value = ''
  clearSessionHeader()
})

function closePermMenu(e: MouseEvent) {
  if (hostFilterEl.value && !hostFilterEl.value.contains(e.target as Node)) {
    hostFilterOpen.value = false
  }
  if (permDropdownEl.value && !permDropdownEl.value.contains(e.target as Node)) {
    showPermMenu.value = false
  }
  if (toolbarOverflowEl.value && !toolbarOverflowEl.value.contains(e.target as Node)) {
    toolbarOverflowOpen.value = false
  }
  if (agentFilterEl.value && !agentFilterEl.value.contains(e.target as Node)) {
    agentFilterOpen.value = false
  }
}
onMounted(() => {
  document.addEventListener('click', closePermMenu)
  window.addEventListener('keydown', onFileChangePanelKeydown)
})
</script>

<style>
.session-layout { position: relative; display: flex; flex: 1; width: 100%; min-width: 0; height: calc(100dvh - var(--topbar-h)); overflow: hidden; }

/* Session Panel */
.session-panel { width: var(--session-list-width, 282px); background: var(--bg-secondary); border-right: 1px solid var(--sidebar-border); display: flex; flex-direction: column; flex-shrink: 0; transition: background var(--transition), border-color var(--transition); }
.session-panel-header { min-height: 66px; padding: 10px 14px 10px 16px; border-bottom: 1px solid var(--sidebar-border); display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.session-panel-heading-copy { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.session-panel-header h3 { min-width: 0; overflow: hidden; color: var(--fg); font-size: 13px; font-weight: 650; line-height: 18px; text-overflow: ellipsis; white-space: nowrap; }
.session-panel-heading-copy > span { overflow: hidden; color: var(--fg-tertiary); font: 10px/14px var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
.session-new-button { width: 32px; height: 32px; flex: 0 0 auto; border-color: var(--border); background: var(--surface); color: var(--accent); box-shadow: none; }
.session-new-button:hover { border-color: var(--border-light); background: var(--surface-hover); color: var(--accent-hover); }
.agent-filter-popover { position: relative; padding: 8px 10px; border-bottom: 1px solid var(--sidebar-border); }
.host-filter-popover { position: relative; padding: 10px 10px 0; }
.host-filter-trigger.agent-filter-trigger { height: 52px; text-align: left; }
.host-filter-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.host-filter-copy > span, .host-filter-copy > small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.host-filter-copy > span { color: var(--fg); font-size: 12px; }
.host-filter-copy > small { color: var(--fg-tertiary); font-size: 10px; font-weight: 400; }
.host-filter-menu.agent-filter-menu { top: calc(100% + 5px); padding: 7px; }
.host-filter-search { width: 100%; min-width: 0; padding: 9px; border: 1px solid var(--border-light); border-radius: var(--radius-sm); background: var(--bg); color: var(--fg); font: 12px var(--font-body); }
.host-filter-search:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.host-filter-options { max-height: min(360px, 45dvh); overflow-y: auto; margin-top: 5px; }
.host-filter-option.agent-filter-option { grid-template-columns: 7px minmax(0, 1fr) auto 12px; min-height: 53px; }
.host-filter-option[aria-pressed="true"] { background: var(--accent-muted); }
.host-filter-option:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.host-filter-option .status-dot { width: 6px; height: 6px; }
.host-filter-check { color: var(--accent); }
.host-filter-empty { padding: 20px 10px; color: var(--fg-secondary); text-align: center; font-size: 12px; }
.host-filter-empty button, .session-filter-notice button { border: 0; background: transparent; color: var(--accent); cursor: pointer; font: inherit; padding: 5px; }
.session-filter-notice { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; flex-shrink: 0; padding: 7px 18px; border-bottom: 1px solid var(--border); background: var(--accent-subtle); color: var(--fg-secondary); font-size: 11px; }
.agent-filter-trigger { width: 100%; min-width: 0; height: 34px; display: grid; grid-template-columns: 18px minmax(0, 1fr) 18px; align-items: center; gap: 8px; padding: 0 10px; overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--fg-secondary); background: var(--surface); cursor: pointer; transition: color .15s, border-color .15s, background .15s; }
.agent-filter-trigger:hover, .agent-filter-trigger[aria-expanded="true"] { border-color: var(--border-light); color: var(--fg); background: var(--surface-hover); }
.agent-filter-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.agent-filter-trigger > svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.agent-filter-chevron { justify-self: end; transition: transform .15s ease; }
.agent-filter-trigger[aria-expanded="true"] .agent-filter-chevron { transform: rotate(180deg); }
.agent-filter-trigger-label { min-width: 0; overflow: hidden; font-size: 11.5px; font-weight: 600; line-height: 1; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
.agent-filter-menu { position: absolute; z-index: 60; top: calc(100% - 3px); right: 10px; left: 10px; display: flex; flex-direction: column; gap: 2px; padding: 5px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-lg); }
.agent-filter-option { width: 100%; min-width: 0; min-height: 34px; display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 6px 8px; overflow: hidden; border: 0; border-radius: var(--radius-sm); color: var(--fg-secondary); background: transparent; font: 12px/1.2 var(--font-body); text-align: left; cursor: pointer; }
.agent-filter-option:hover, .agent-filter-option:focus-visible { color: var(--fg); background: var(--surface-hover); outline: none; }
.agent-filter-option[aria-checked="true"] { color: var(--fg); background: var(--accent-muted); }
.agent-filter-check { width: 14px; height: 14px; opacity: 0; fill: none; stroke: var(--accent); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.agent-filter-option[aria-checked="true"] .agent-filter-check { opacity: 1; }
.agent-filter-option-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-filter-count { min-width: 20px; color: var(--fg-tertiary); font: 10.5px/1 var(--font-mono); text-align: right; }
.sync-end{color:var(--error);white-space:nowrap;font-weight:600;cursor:pointer;min-height:44px;margin-left:auto}
.sync-history,.sync-blocked { display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:10px;font-size:13px;color:var(--fg-secondary);background:var(--bg-secondary); }
.sync-blocked {background:var(--warning-bg);color:var(--warning)}
.sync-history strong{flex:none}
.session-panel-presence .sync-control + .session-search-toggle{margin-left:4px}
.session-panel-presence { display: flex; align-items: center; gap: 7px; box-sizing: border-box; flex: 0 0 36px; padding: 0 14px; }
.session-panel-presence .status-dot { width: 6px; height: 6px; flex: 0 0 auto; }
.session-panel-presence-copy { min-width: 0; overflow: hidden; color: var(--fg-tertiary); font-size: 11px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
.session-list { flex: 1; overflow-y: auto; padding: 6px 8px 16px; scrollbar-gutter: stable; }
.sl-fold { cursor: pointer; font-size: 12px; color: var(--fg-tertiary); user-select: none; line-height: 1; flex-shrink: 0; width: 12px; text-align: center; transition: color 0.15s; }
.sl-fold:hover { color: var(--fg); }
.sl-children { padding: 2px 0 6px 26px; display: flex; flex-direction: column; gap: 2px; }
.sl-child { display: flex; align-items: center; gap: 6px; padding: 3px 6px; font-size: 12px; color: var(--fg-secondary); border-radius: var(--radius-sm); cursor: pointer; transition: background var(--transition), color var(--transition); }
.sl-child:hover { background: var(--hover); color: var(--fg); }
.sl-child.active { background: var(--accent-bg, rgba(99,102,241,0.12)); color: var(--accent); }
.sl-child-indent { color: var(--fg-tertiary); flex-shrink: 0; }
.sl-child-title { color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.session-list-item { display: flex; align-items: center; gap: 9px; min-height: 54px; padding: 8px 9px; border: 1px solid transparent; border-radius: var(--radius-md); cursor: pointer; transition: background 0.15s, border-color 0.15s, opacity 0.25s ease, transform .15s ease; margin-bottom: 3px; }
.session-list-item.in-project { margin-left: 13px; }
.session-new-badge { display: inline-flex; margin-left: 6px; padding: 1px 4px; border-radius: 4px; color: var(--accent); background: var(--accent-muted); font: 700 9px/13px var(--font-body); vertical-align: middle; }
.project-section-label { display: flex; align-items: center; justify-content: space-between; margin: 9px 8px 7px; color: var(--fg-secondary); font-size: 10px; font-weight: 700; letter-spacing: .09em; }
.project-load-more { width: calc(100% - 13px); margin-left: 13px; color: var(--accent); font-size: 11px; }
.project-heading { display: flex; align-items: center; position: relative; min-height: 37px; margin-top: 8px; padding: 0 6px; color: var(--fg-secondary); font-size: 12px; font-weight: 650; border-radius: 7px; }
.project-heading:hover { background: var(--surface-hover); }
.project-toggle { display: flex; align-items: center; gap: 7px; flex: 1; min-width: 0; height: 36px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.project-toggle svg { width: 17px; height: 17px; flex-shrink: 0; }
.project-toggle span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-heading small { margin-left: auto; color: var(--fg-tertiary); font: 10px var(--font-mono); }
.project-menu-button { border: 0; background: transparent; color: var(--fg-tertiary); cursor: pointer; padding: 4px; }
.project-menu { position: absolute; right: 4px; top: 32px; z-index: 40; min-width: 155px; padding: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; box-shadow: var(--shadow-lg); }
.project-menu button { display: block; width: 100%; padding: 7px 9px; border: 0; border-radius: 5px; background: none; color: var(--fg); text-align: left; cursor: pointer; }
.project-menu button.danger { color: var(--error); }
.project-menu button:hover { background: var(--surface-hover); }
.ungrouped-heading { margin-top: 14px; border-top: 1px solid var(--border); border-radius: 0; }
.archived-entry,.archive-back { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; margin-top: 8px; padding: 0 10px; background: transparent; border: 0; border-radius: 8px; color: var(--fg-secondary); text-align: left; cursor: pointer; }
.archived-entry:hover,.archive-back:hover { background: var(--surface-hover); color: var(--fg); }
.archived-entry span { margin-left: auto; }
.session-list-item:hover { border-color: var(--border); background: var(--surface-hover); }
.session-list-item.pending-delete { opacity: 0.35; pointer-events: none; }
.session-list-item.active { border-color: color-mix(in srgb, var(--accent) 28%, transparent); background: var(--sidebar-active); box-shadow: inset 2px 0 0 var(--accent); }
.session-list-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.session-list-item .sl-status { flex-shrink: 0; }
.session-list-item .sl-info { flex: 1; min-width: 0; }
.session-list-item .sl-title { overflow: hidden; color: var(--fg); font-size: 13px; font-weight: 600; line-height: 18px; text-overflow: ellipsis; white-space: nowrap; }
.session-list-item .session-pin-badge { margin-right: 5px; }
.session-list-item .ss-rename-input { background: var(--bg); border: 1px solid var(--accent); border-radius: var(--radius-sm); box-shadow: 0 0 0 3px var(--accent-muted); color: var(--fg); font-family: var(--font-body); font-size: 13px; font-weight: 500; padding: 3px 6px; outline: none; width: 100%; }
.session-list-item .sl-title.mono { font-family: var(--font-mono); font-size: 12px; color: var(--accent); }
.session-list-item .sl-meta { display: flex; align-items: center; gap: 6px; min-width: 0; margin-top: 3px; overflow: hidden; color: var(--fg-tertiary); font-size: 11px; line-height: 15px; text-overflow: ellipsis; white-space: nowrap; }
.session-list-item .sl-meta .agent-badge { flex-shrink: 0; }

/* Chat Area */
.chat-area { --composer-float-clearance: 156px; flex: 1; display: flex; flex-direction: column; position: relative; min-width: 0; max-width: 100%; overflow: hidden; background: var(--bg); transition: background var(--transition); }

/* Toolbar: identity is allowed to shrink; actions always retain a stable lane. */
.chat-toolbar { min-height: 62px; border-bottom: 1px solid var(--border); display: flex; align-items: center; padding: 7px 100px 7px 18px; gap: 16px; background: color-mix(in srgb, var(--topbar-bg) 92%, transparent); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); transition: background var(--transition), border-color var(--transition); }
.session-toolbar-identity { flex: 1 1 auto; min-width: 120px; display: flex; align-items: center; gap: 10px; }
.session-toolbar-back { width: 34px; height: 34px; flex: 0 0 auto; display: grid; place-items: center; border: 1px solid transparent; border-radius: var(--radius-md); color: var(--fg-secondary); background: transparent; cursor: pointer; }
.session-toolbar-back:hover { color: var(--fg); border-color: var(--border); background: var(--surface-hover); }
.session-toolbar-back:focus-visible, .toolbar-more-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.session-toolbar-back svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.session-toolbar-titles { min-width: 0; display: flex; flex: 1; flex-direction: column; gap: 2px; }
.session-toolbar-title, .session-toolbar-host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-toolbar-title { color: var(--fg); font-size: 14px; font-weight: 650; line-height: 19px; letter-spacing: -0.01em; }
.session-toolbar-host { display: flex; align-items: center; gap: 6px; color: var(--fg-tertiary); font: 10.5px/14px var(--font-mono); }
.session-toolbar-host i { width: 3px; height: 3px; flex: 0 0 auto; border-radius: 50%; background: currentColor; opacity: .7; }
.session-toolbar-host span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-toolbar-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 7px; }
.session-toolbar-actions > .context-pill,
.session-toolbar-actions > .model-pill,
.session-toolbar-actions > .effort-pill { display: none; }
.plan-toolbar-button { min-height: 32px; display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--fg-secondary); background: transparent; font: 600 11px/1 var(--font-mono); cursor: pointer; }
.plan-toolbar-button:hover { color: var(--fg); background: var(--surface-hover); }
.plan-toolbar-button.active { border-color: var(--accent); color: var(--accent); background: var(--accent-muted); }
.plan-toolbar-button.complete { color: var(--success); }
.plan-toolbar-button svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.file-change-toolbar-button { min-height: 32px; display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--fg-secondary); background: transparent; font: 600 11px/1 var(--font-mono); cursor: pointer; }
.file-change-toolbar-button:hover { color: var(--fg); background: var(--surface-hover); }
.file-change-toolbar-button.active { border-color: var(--accent); color: var(--accent); background: var(--accent-muted); }
.file-change-toolbar-button svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.file-change-side-panel { min-width: 0; display: flex; flex-direction: column; overflow: hidden; height: min(70dvh, 740px); }
.file-change-panel-summary { margin: 0; padding: 8px 14px; color: var(--fg-tertiary); font: 11px/1.4 var(--font-mono); }
.file-change-panel-list { min-height: 0; display: flex; flex: 1; flex-direction: column; gap: 10px; overflow-y: auto; padding: 12px 14px 18px; background: var(--bg); scrollbar-gutter: stable; }
.file-change-panel-list .file-change-card { width: 100%; flex: 0 0 auto; }
.status-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: var(--radius-full); font-size: 12px; font-weight: 600; }
.status-pill.running { background: var(--success-bg); color: var(--success); }
.status-pill .pulse { width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: pulse-green 1.5s infinite; }
.model-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: var(--radius-full); font-size: 12px; font-weight: 600; background: var(--accent-muted); color: var(--accent); max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.effort-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: var(--radius-full); font-size: 12px; font-weight: 600; background: var(--warning-bg); color: var(--warning); white-space: nowrap; }

.status-pill.loading-more { flex-shrink: 0; white-space: nowrap; }
.status-pill.loading-more .status-pill-label { display: inline !important; }
.status-pill.loading-more .pulse { animation: history-loading-pulse 1s ease-in-out infinite; }
.cached-tool-summary { display: flex; align-items: center; gap: 10px; min-height: 54px; padding: 9px 12px; border: 1px solid var(--border); border-radius: 9px; color: var(--fg-tertiary); }
.cached-tool-summary > svg { width: 18px; height: 18px; flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 1.5; }
.cached-tool-summary > div { min-width: 0; }
.cached-tool-summary strong { display: block; color: var(--fg); font-size: 13px; }
.cached-tool-summary small { margin-left: 6px; font: 11px var(--font-mono); color: var(--fg-tertiary); }
.cached-tool-summary span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
@keyframes history-loading-pulse { 50% { opacity: .35; } }
@media(prefers-reduced-motion: reduce) { .status-pill.loading-more .pulse { animation: none; } }
.cache-preview-notice { padding: 8px 14px; color: var(--fg-tertiary); font-size: 12px; }
.session-id-box { min-height: 32px; display: flex; align-items: center; gap: 6px; padding: 3px 5px 3px 9px; background: transparent; border: 1px solid var(--border); border-radius: var(--radius-md); }
.session-id-text { font-family: var(--font-mono); font-size: 12px; color: var(--fg-secondary); }
.copy-btn { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; background: none; border: none; color: var(--fg-tertiary); cursor: pointer; border-radius: 4px; padding: 0; transition: color 0.15s, background 0.15s; }
.copy-btn:hover { color: var(--accent); background: var(--accent-muted); }
.toolbar-overflow { display: flex; align-items: center; gap: 6px; position: absolute; z-index: 55; top: 15px; right: 18px; flex: 0 0 auto; }
.toolbar-more-btn { width: 32px; height: 32px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--fg-secondary); background: transparent; cursor: pointer; }
.toolbar-more-btn:hover, .toolbar-more-btn[aria-expanded="true"] { color: var(--fg); border-color: var(--accent); background: var(--accent-muted); }
.progress-jump{align-self:center;background:var(--surface,var(--bg));color:var(--accent);border:1px solid var(--border);font-size:12px;border-radius:15px;cursor:pointer;padding:5px 12px;z-index:4;position:absolute;top:5px;max-width:75%}
.toolbar-more-btn svg { width: 17px; height: 17px; fill: currentColor; }
.toolbar-overflow-menu { max-height: 75dvh; overflow-y: auto; position: absolute; z-index: 55; top: calc(100% + 8px); right: 0; width: 248px; display: block; padding: 6px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-lg); animation: menu-in .14s ease-out; }
.toolbar-overflow-metrics { display: flex; flex-wrap: wrap; gap: 5px; padding: 5px 5px 9px; border-bottom: 1px solid var(--border); }
.toolbar-overflow-metrics:empty { display: none; }
.toolbar-overflow-metric { max-width: 100%; overflow: hidden; padding: 4px 7px; border-radius: var(--radius-full); color: var(--fg-secondary); background: var(--surface-active); font: 10px/1 var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
.toolbar-overflow-item { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 9px; border: 0; border-radius: var(--radius-sm); color: var(--fg-secondary); background: transparent; font: 12px/1.5 var(--font-body); text-align: left; cursor: pointer; }
.toolbar-overflow-item.verify-control { flex-direction: column; gap: 3px; align-items: flex-start; text-align: left; white-space: normal; overflow-wrap:anywhere; }
.verify-control span {font-size:12px;color:var(--fg-secondary)}
.toolbar-overflow-item:hover { color: var(--fg); background: var(--surface-hover); }
.toolbar-overflow-item code { color: var(--fg-tertiary); font: 10px/1 var(--font-mono); }
.toolbar-overflow-action { width: 100%; font: 12px/1.5 var(--font-body); }
.toolbar-overflow-action.active { color: var(--accent); background: var(--accent-muted); }
.toolbar-overflow-action.complete { color: var(--success); }
.toolbar-overflow-item-label { min-width: 0; display: inline-flex; align-items: center; gap: 8px; overflow: hidden; }
.toolbar-overflow-item-label > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toolbar-overflow-item-label svg { width: 15px; height: 15px; flex: 0 0 auto; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.toolbar-overflow-separator { height: 1px; margin: 5px 4px; background: var(--border); }
@keyframes menu-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }

/* Messages */
.latest-refresh-feedback { position: absolute; bottom: 12px; align-self: center; z-index: 3; pointer-events: none; background: var(--surface); color: var(--fg-secondary); border: 1px solid var(--border); border-radius: 16px; padding: 5px 12px; font-size: 12px; }
.chat-message-viewport { position:relative; display:flex; flex-direction:column; flex:1; min-height:0; overflow:hidden; }
.chat-messages { clip-path: inset(0 0 var(--read-cutoff, 0px)); flex: 1; min-height: 0; width: 100%; overflow-y: auto; overflow-x: hidden; padding: 24px var(--session-content-gutter) calc(24px + var(--composer-float-clearance)); display: flex; flex-direction: column; align-items: stretch; gap: 14px; position: relative; overflow-anchor: none; scrollbar-gutter: stable; background: var(--bg); }
/* min-width:0 lets long content (code/URLs) wrap instead of overflowing
   horizontally. max-width + center keeps lines readable on wide screens.
   User bubbles are excluded (they use fit-content + right align). */
/* Agent text: adaptive width — short replies stay narrow, long content grows to 760px.
   Left-aligned (natural document flow), unlike centered tool cards. */
.chat-messages > .agent-block { min-width: 0; max-width: 760px; width: fit-content; align-self: flex-start; }
/* Errors / banners: full width within 860px, centered. (tool-wrap + receipt-card excluded — left-aligned) */
.chat-messages > *:not(.msg):not(.agent-block):not(.tool-wrap):not(.tool-call-group):not(.receipt-card):not(.turn-status-bar):not(.unified-reply) { min-width: 0; max-width: 860px; width: 100%; align-self: center; }
.chat-messages > .unified-reply { min-width: 0; max-width: var(--session-reply-max-width, 860px); width: 100%; align-self: center; }
/* Tool cards: left-aligned, not centered. */
.chat-messages > .tool-wrap, .chat-messages > .tool-call-group { min-width: 0; max-width: 860px; width: 100%; align-self: flex-start; }
.chat-messages > *.msg { min-width: 0; max-width: 78%; }
.chat-messages > .banner { margin-bottom: 0; }
.chat-messages > .messages-bottom-spacer { width: 100%; max-width: none; min-height: 0; flex: 1 0 0; }
.turn-group-header { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: var(--session-reply-max-width, 860px); width: 100%; align-self: center; padding: 9px 2px 2px; border: 0; border-top: 1px solid var(--border); border-radius: 0; color: var(--fg-secondary); background: transparent; font: 600 11px/1 var(--font-mono); }
.turn-group-label { color: var(--fg-tertiary); text-transform: uppercase; letter-spacing: .04em; }
.turn-group-state { color: var(--warning); }
.turn-group-continuation { color: var(--accent); }
.turn-group-aux-toggle { margin-left: auto; padding: 4px 7px; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--fg-secondary); background: transparent; font: inherit; cursor: pointer; }
.turn-group-aux-toggle:hover { color: var(--fg); }
.turn-unknown-event { min-width: 0; max-width: 820px; width: 100%; align-self: center; padding: 10px 12px; border-left: 3px solid var(--warning); color: var(--fg-secondary); background: var(--surface); font: 12px/1.45 var(--font-mono); }
.request-deep-link-target { animation: request-deep-link-highlight 1.8s ease-out; }
@keyframes request-deep-link-highlight {
  0%, 30% { outline: 3px solid var(--warning); outline-offset: 3px; }
  100% { outline: 3px solid transparent; outline-offset: 6px; }
}

/* Empty state */
.session-history-loading { min-height: 180px; display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 40px 20px; color: var(--fg-secondary); text-align: center; }
.session-history-spinner { width: 28px; height: 28px; border: 2px solid var(--border-light); border-top-color: var(--accent); border-radius: 50%; animation: session-history-spin .8s linear infinite; }
.session-history-loading-title { font-size: 14px; font-weight: 600; }
.session-history-loading-slow { max-width: 360px; color: var(--fg-tertiary); font-size: 12px; line-height: 1.5; }
.session-history-retry { min-height: 36px; margin-top: 2px; padding: 7px 16px; border: 1px solid var(--border-light); border-radius: var(--radius-md); color: var(--accent); background: var(--surface); font: 600 13px/1 var(--font-body); cursor: pointer; }
.session-history-retry:hover { border-color: var(--accent); background: var(--accent-muted); }
.session-history-retry:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@keyframes session-history-spin { to { transform: rotate(360deg); } }
.chat-empty-state { display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1; gap: 12px; padding: 40px 20px; text-align: center; }
.chat-empty-state .empty-icon { color: var(--fg-tertiary); opacity: 0.4; }
.chat-empty-state .empty-title { font-size: 16px; font-weight: 600; color: var(--fg-secondary); }
.chat-empty-state .empty-desc { font-size: 13px; color: var(--fg-tertiary); line-height: 1.5; max-width: 360px; }

/* Welcome empty state — fills entire chat-area when no sessions exist */
.chat-welcome { display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1; gap: 16px; padding: 40px 20px; text-align: center; }
.chat-welcome .welcome-icon { color: var(--fg-tertiary); opacity: 0.3; }
.chat-welcome .welcome-title { font-size: 20px; font-weight: 600; color: var(--fg-secondary); margin: 0; }
.chat-welcome .welcome-desc { font-size: 14px; color: var(--fg-tertiary); line-height: 1.6; max-width: 380px; margin: 0; }
.chat-welcome .welcome-btn { margin-top: 8px; padding: 10px 24px; font-size: 14px; }
/* Scroll-to-bottom: floats centered above the input bar. Auto-hides (v-if)
   when content is already scrolled to the bottom (autoScroll === true). */
/* Scroll-to-bottom: absolute child of chat-input-area, pinned above its top
   edge. Takes zero flex space — doesn't shrink chat-messages. */
.scroll-to-bottom { position: absolute; top: -40px; left: 50%; transform: translateX(-50%); width: 32px; height: 32px; border-radius: 50%; border: 1px solid var(--border); background: var(--surface); color: var(--fg-secondary); cursor: pointer; display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 10px rgba(0,0,0,0.3); transition: background 0.15s, color 0.15s; z-index: 50; pointer-events: auto; }
.scroll-to-bottom:hover { background: var(--surface-hover); color: var(--fg); }
.scroll-btn-enter-active, .scroll-btn-leave-active { transition: opacity 0.25s ease; }
.scroll-btn-enter-from, .scroll-btn-leave-to { opacity: 0; }

/* Messages — message type styles (msg-user/msg-agent/tool-card/msg-error)
   now live in their own components under components/messages/. The timeline
   and chat-input styles below remain here because they are layout concerns
   of this view, not reusable message rendering. */

/* Timeline */
.timeline { display: flex; align-items: center; justify-content: space-between; padding: 12px 18px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); margin-bottom: 2px; flex-shrink: 0; }
.timeline .milestone { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.timeline .milestone .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--border); }
.timeline .milestone .dot.active { background: var(--success); }
.timeline .milestone .dot.current { background: var(--success); animation: pulse-green 1.5s infinite; }
.timeline .milestone .label { font-size: 11px; color: var(--fg-tertiary); }
.timeline .milestone .label.active { color: var(--fg-secondary); }
.timeline .milestone .time { font-size: 10px; color: var(--fg-tertiary); font-family: var(--font-mono); }
.timeline .line { flex: 1; height: 1px; background: var(--border); margin: 0 12px; align-self: flex-start; margin-top: 4px; }
.timeline .line.done { background: var(--success); }

/* Floating composer: sits on the session surface without reserving a separate
   footer. The message list owns matching bottom clearance so its final row can
   still scroll above the composer. */
.chat-input-area { position: absolute; z-index: 4; right: 0; bottom: 0; left: 0; padding: 0 var(--session-content-gutter) 20px; background: transparent; pointer-events: none; }
.chat-input-area.ended { display: flex; align-items: center; justify-content: center; padding: 0 var(--session-content-gutter) 20px; }
.chat-input-area.ended:has(.zcode-task-progress) { flex-direction: column; gap: 4px; }
.ended-text { color: var(--fg-tertiary); font-size: 13px; }
.readonly-hint { color: var(--fg-tertiary); font-size: 13px; font-style: italic; }
.host-offline-notice { width: min(760px, 100%); min-height: 52px; display: flex; align-items: center; justify-content: center; gap: 9px; padding: 12px 16px; border: 1px solid color-mix(in srgb, var(--warning) 34%, var(--border)); border-radius: var(--radius-lg); color: var(--warning); background: color-mix(in srgb, var(--surface) 94%, transparent); box-shadow: var(--shadow-md), inset 3px 0 0 color-mix(in srgb, var(--warning) 72%, transparent); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); font-size: 13px; font-weight: 600; text-align: center; pointer-events: auto; animation: bar-in .18s ease-out; }
.host-offline-notice svg { width: 17px; height: 17px; flex: 0 0 auto; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.unmanaged-readonly-notice { width: min(760px, 100%); display: grid; grid-template-columns: 38px minmax(0, 1fr) auto; align-items: center; gap: 12px; padding: 11px 12px; border: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border)); border-radius: var(--radius-lg); color: var(--fg-secondary); background: color-mix(in srgb, var(--surface) 94%, transparent); box-shadow: var(--shadow-md), inset 3px 0 0 color-mix(in srgb, var(--accent) 70%, transparent); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); animation: bar-in .18s ease-out; }
.unmanaged-readonly-icon { width: 38px; height: 38px; display: grid; place-items: center; border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border)); border-radius: 11px; color: var(--accent); background: var(--accent-muted); }
.unmanaged-readonly-icon svg { width: 19px; height: 19px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.unmanaged-readonly-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.unmanaged-readonly-heading { display: flex; align-items: center; gap: 7px; }
.unmanaged-readonly-heading strong { color: var(--fg); font-size: 12px; font-weight: 650; letter-spacing: .01em; }
.unmanaged-readonly-heading small { padding: 2px 6px; border-radius: var(--radius-full); color: var(--accent); background: var(--accent-muted); font-size: 9px; font-weight: 650; line-height: 1.3; }
.unmanaged-readonly-description { overflow: hidden; color: var(--fg-tertiary); font-size: 11px; line-height: 1.45; text-overflow: ellipsis; white-space: nowrap; }
.unmanaged-readonly-agent { max-width: 112px; overflow: hidden; padding: 5px 8px; border: 1px solid var(--border); border-radius: var(--radius-full); color: var(--fg-secondary); background: var(--surface-active); font: 10px/1 var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }

.chat-input-container { position: relative; container-type: inline-size; pointer-events: auto; background: var(--surface); border: 1px solid var(--border-light); border-radius: var(--radius-xl); box-shadow: var(--shadow-md); transition: border-color 0.15s, box-shadow 0.15s, background var(--transition); }
.chat-input-container.focused { border-color: var(--border-focus); box-shadow: var(--shadow-md), 0 0 0 3px var(--accent-muted); }

.chat-textarea { width: 100%; background: none; border: none; color: var(--fg); font-size: 14px; font-family: var(--font-body); line-height: 1.55; outline: none; resize: none; padding: 13px 16px 5px; min-height: 64px; max-height: 400px; overflow-y: auto; }
/* Drag handle above the textarea — user drags up/down to resize; the handle
   rides the container's top edge and moves with it as height changes. */
.textarea-resize-handle { height: 6px; margin: 4px 8px 0; cursor: ns-resize; display: flex; align-items: center; justify-content: center; border-radius: 3px; transition: background 0.15s; }
.textarea-resize-handle::after { content: ''; width: 32px; height: 3px; border-radius: 2px; background: var(--border-light); transition: background 0.15s; }
.textarea-resize-handle:hover::after { background: var(--accent); }
.chat-textarea::placeholder { color: var(--fg-tertiary); }
.chat-textarea:disabled { opacity: 0.5; }

/* Bottom control row */
.input-controls { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; padding: 7px 9px 9px 12px; gap: 8px; }

.input-controls.waiting-for-control { position: relative; }
.waiting-for-control .perm-dropdown, .waiting-for-control .input-meta { visibility: hidden; }
.composer-wait { position: absolute; left: 12px; right: 52px; bottom: 9px; min-height: 32px; min-width: 0; display: flex; align-items: center; gap: 8px; color: var(--fg-secondary); font-size: 12px; }
.composer-wait button { color: var(--accent); font: inherit; background: none; border: 0; padding: 4px; cursor: pointer; }
.composer-pending .textarea-resize-handle { visibility: hidden; }
@media (prefers-reduced-motion: reduce) {
  .chat-input-area .chat-input-container, .chat-input-area .input-actions .action-btn > svg { animation: none; transition: none; }
}
/* Permission dropdown (left) */
.perm-dropdown { position: relative; }
.perm-trigger { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; background: none; border: none; color: var(--fg-secondary); font-size: 12px; cursor: pointer; border-radius: var(--radius-sm); transition: color 0.15s, background 0.15s; font-family: var(--font-body); }
.perm-trigger:hover { color: var(--fg); background: var(--surface-hover); }
.perm-trigger:disabled { opacity: .45; cursor: not-allowed; }
.perm-label { font-weight: 500; }

/* Current model pill (right) */
.model-pill { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; font-size: 11px; color: var(--fg-tertiary); font-family: var(--font-mono); cursor: default; max-width: 180px; }
.model-pill svg { flex-shrink: 0; }
.model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.perm-menu { position: absolute; bottom: calc(100% + 4px); left: 0; min-width: 140px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-md); box-shadow: 0 4px 16px rgba(0,0,0,0.3); padding: 4px; z-index: 30; }
.perm-menu-item { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 8px 10px; background: none; border: none; color: var(--fg); font-size: 13px; cursor: pointer; border-radius: var(--radius-sm); transition: background 0.1s; font-family: var(--font-body); }
.perm-menu-item:hover { background: var(--surface-hover); }
.perm-menu-item.active { color: var(--accent); }
.perm-menu-item.active svg { color: var(--accent); }
.perm-menu-item:disabled { opacity: .45; cursor: not-allowed; }
.perm-menu-copy { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; }
.perm-menu-copy small { color: var(--fg-tertiary); font-size: 11px; font-weight: 400; }
.permission-error { position: absolute; left: 0; bottom: 100%; margin-bottom: 6px; white-space: nowrap; color: var(--warning); font-size: 11px; }
.perm-menu-enter-active, .perm-menu-leave-active { transition: opacity 0.15s, transform 0.15s; }
.perm-menu-enter-from, .perm-menu-leave-to { opacity: 0; transform: translateY(4px); }

/* Metadata can shrink independently; actions always keep their hit target. */
.input-meta { min-width: 0; display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.input-meta .model-pill { min-width: 0; flex: 0 1 auto; max-width: 180px; }
.input-actions { display: flex; align-items: center; gap: 8px; }
.ctx-indicator { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; font-size: 11px; color: var(--fg-tertiary); font-family: var(--font-mono); cursor: help; white-space: pre-line; }

.action-btn { width: 32px; height: 32px; border-radius: 50%; border: none; display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; transition: background 0.15s, opacity 0.15s; }

@container (max-width: 620px) {
  .input-controls { grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: minmax(25px, auto) auto; row-gap: 4px; }
  .input-meta { grid-column: 1 / -1; grid-row: 1; justify-content: flex-start; }
  .perm-dropdown { grid-column: 1; grid-row: 2; }
  .input-actions { grid-column: 2; grid-row: 2; }
  .input-meta .model-pill { max-width: 120px; }
  .input-meta:has(.codex-model-picker) { justify-content: flex-end; }
  .effort-prefix { display: none; }
}
.send-btn { background: var(--accent); color: #fff; }
.send-btn:hover:not(:disabled) { background: var(--accent-hover); }
.send-btn:disabled { background: var(--border); color: var(--fg-tertiary); cursor: not-allowed; }
.stop-btn { background: var(--fg); color: var(--bg); }
.stop-btn:hover:not(:disabled) { opacity: 0.85; }
.stop-btn:disabled { background: var(--border); color: var(--fg-tertiary); cursor: not-allowed; }
.stop-btn.escalated { background: #e5484d; animation: stop-pulse 1s ease-in-out infinite; }
@keyframes stop-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.7; } }

/* 停止操作错误提示:relay 返回 daemon_unreachable/session_not_found 时,
   在停止按钮旁短暂提示,3.5s 自动消失。不写入消息流。 */
.stop-error-hint {
  font-size: 11px;
  color: var(--fg-tertiary);
  white-space: normal;
  overflow-wrap: anywhere;
  max-width: 32em;
  margin-right: 4px;
}
.opencode-notice {
  align-self: flex-start;
  max-width: 720px;
  padding: 5px 9px;
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
  color: var(--fg-tertiary);
  font-size: 12px;
}
.model-switch-notice {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  max-width: 720px;
  padding: 5px 2px;
  color: var(--fg-tertiary);
  font-size: 12px;
}
.model-switch-notice svg { flex-shrink: 0; color: var(--accent); }
.model-switch-notice code { color: var(--fg-secondary); font: 600 11px/1.2 var(--font-mono); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.25s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

/* Turn status bar: sits inside the message stream, visually part of it
   (left-aligned, same width as agent replies, no separating border). */
.turn-status-bar {
  animation: bar-in 0.2s ease;
  display: flex; align-items: center; gap: 10px;
  align-self: flex-start;
  max-width: 720px; width: fit-content;
  padding: 6px 2px;
  font-size: 12px; color: var(--fg-tertiary);
  animation: fade-in 0.3s ease;
}
.turn-status-bar .status-dot.working {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--accent);
  animation: loading-bounce 1.2s ease-in-out infinite;
}
.turn-status-bar .status-check { color: var(--accent); flex-shrink: 0; }
.turn-status-bar .status-text { color: var(--fg-secondary); }
.turn-status-bar .status-timer {
  font-family: var(--font-mono); font-weight: 600; color: var(--fg);
}
.turn-status-bar .status-tokens { color: var(--fg-tertiary); }
.turn-status-bar .status-ended-at { color: var(--fg-tertiary); font: 11px/1.2 var(--font-mono); white-space: nowrap; }
.turn-status-bar .status-copy-btn {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 11px; color: var(--fg-tertiary);
  background: none; border: none; cursor: pointer;
  border-radius: 4px; padding: 3px 8px;
  transition: color 0.15s, background 0.15s;
}
.turn-status-bar .status-copy-btn:hover { color: var(--fg); background: var(--surface-hover); }
@keyframes loading-bounce {
  0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
  40% { opacity: 1; transform: scale(1.2); }
}
@keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes bar-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }

@media (min-width: 769px) {
  .session-panel-header,
  .chat-toolbar { box-sizing: border-box; height: 66px; min-height: 66px; flex-shrink: 0; }
}
@media (max-width: 1024px) {
  .session-layout { height: calc(100dvh - var(--topbar-h)); }
}
@media (max-width: 1180px) and (min-width: 769px) {
  .session-toolbar-actions > .context-pill,
  .session-toolbar-actions > .model-pill,
  .session-toolbar-actions > .effort-pill,
  .session-id-box { display: none; }
}
@media (max-width: 900px) and (min-width: 769px) {
  .chat-toolbar { padding: 7px 94px 7px 12px; gap: 8px; }
  .status-pill { padding: 5px 7px; }
  .status-pill-label { display: none; }
  .session-toolbar-identity { min-width: 0; }
}
@media (max-width: 768px) {
  .session-layout { height: calc(var(--visual-viewport-bottom, 100dvh) - var(--mobile-topbar-h, 56px)); }
  .chat-area { --composer-float-clearance: 112px; }
  .session-layout > .session-panel,
  .session-layout .chat-toolbar { display: none; }
  .session-fullscreen .chat-toolbar { display: flex; padding-right: 104px; }
  .session-fullscreen .chat-toolbar .session-toolbar-actions > :not(.status-pill) { display: none; }
  .session-fullscreen .chat-toolbar .status-pill { display: flex; }
  .mobile-session-toolbar-overflow {
    position: fixed;
    z-index: 82;
    top: max(6px, env(safe-area-inset-top));
    right: 12px;
  }
  .mobile-session-toolbar-overflow .toolbar-more-btn {
    width: 44px;
    height: 44px;
    border-color: transparent;
    border-radius: var(--radius-md);
    color: var(--fg);
    background: transparent;
  }
  .mobile-session-toolbar-overflow .toolbar-more-btn:active,
  .mobile-session-toolbar-overflow .toolbar-more-btn[aria-expanded="true"] { border-color: transparent; color: var(--accent); background: var(--accent-muted); }
  .mobile-session-toolbar-overflow .toolbar-more-btn svg { width: 21px; height: 21px; }
  .mobile-session-toolbar-overflow .toolbar-overflow-menu {
    position: fixed;
    top: calc(var(--mobile-topbar-h, 56px) + 7px);
    right: 10px;
    width: min(300px, calc(100vw - 20px));
    max-height: calc(var(--visual-viewport-height, 100dvh) - var(--mobile-topbar-h, 56px) - 20px);
    overflow-y: auto;
    padding: 8px;
    border-color: var(--border-light);
    border-radius: var(--radius-xl);
    box-shadow: 0 18px 48px rgba(0, 0, 0, .34);
  }
  .mobile-session-toolbar-overflow .toolbar-overflow-metrics { gap: 6px; padding: 6px 6px 10px; }
  .mobile-session-toolbar-overflow .toolbar-overflow-item { min-height: 44px; padding: 10px 11px; font-size: 14px; }
  .mobile-session-toolbar-overflow .toolbar-overflow-item code { font-size: 11px; }
  .file-change-panel-list { padding: 10px 10px max(18px, env(safe-area-inset-bottom)); }
  .chat-messages { padding: 14px var(--session-content-gutter) calc(14px + var(--composer-float-clearance)); gap: 12px; }
  .chat-input-area {
    padding: 4px 0 calc(4px + env(safe-area-inset-bottom));
  }
  .composer-wait { position: static; grid-column: 2 / 4; grid-row: 1; justify-content: center; min-height: 44px; }
  .chat-input-area.composer-focused { padding-bottom: 4px; }
  .unmanaged-readonly-notice { grid-template-columns: 34px minmax(0, 1fr); gap: 10px; padding: 10px; border-radius: var(--radius-md); }
  .unmanaged-readonly-icon { width: 34px; height: 34px; border-radius: 10px; }
  .unmanaged-readonly-agent { display: none; }
  .unmanaged-readonly-description { white-space: normal; }
  .textarea-resize-handle { display: none; }
  /* The top row is a separate utility strip. Only row two is the iOS
     capsule; its side insets animate with focus without scaling the text. */
  .chat-input-container {
    display: grid;
    grid-template-columns: 12% minmax(0, 1fr) max-content 12%;
    grid-template-rows: auto minmax(48px, auto);
    row-gap: 4px;
    isolation: isolate;
    overflow: visible;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    transition: grid-template-columns 250ms ease-out;
  }
  /* Keep the queue label on its own row even when immediate steering
     is available. Three horizontal actions can consume the entire draft. */
  .chat-input-container.has-steer .queue-action { grid-column: 1 / -1; grid-row: 1; }
  .chat-input-container.has-steer .steer-btn { min-height: 44px; grid-column: 1; grid-row: 2; }
  .chat-input-container.has-steer .stop-btn { grid-column: 2; grid-row: 2; }
  .input-actions .queue-action::before { border-radius: 16px; inset-inline: 2px; }
  .chat-input-area .followup-queue { margin-inline: 12px; }
  .chat-input-container::before {
    content: '';
    grid-column: 2 / 4;
    grid-row: 2;
    z-index: -1;
    pointer-events: none;
    border: 1px solid var(--border);
    border-radius: 24px;
    background: color-mix(in srgb, var(--surface) 94%, var(--fg) 6%);
    box-shadow: 0 4px 10px rgba(0, 0, 0, .22);
  }
  .chat-input-container.focused {
    grid-template-columns: 12px minmax(0, 1fr) max-content 12px;
    border-color: transparent;
    box-shadow: none;
  }
  .chat-textarea {
    grid-column: 2;
    grid-row: 2;
    min-width: 0;
    min-height: 48px;
    max-height: 158px;
    display: block;
    overflow-y: auto;
    overscroll-behavior: contain;
    resize: none;
    padding: 13px 4px 13px 16px;
    /* 16px prevents Safari's focus zoom; native iOS uses 15pt. */
    font-size: 16px;
    line-height: 22px;
    caret-color: var(--accent);
  }
  .chat-textarea::placeholder { color: var(--fg-secondary); }
  .input-controls { display: contents; }
  .perm-dropdown {
    grid-column: 1 / 3;
    grid-row: 1;
    align-self: center;
    justify-self: start;
    min-width: 0;
    margin-left: 12px;
    z-index: 2;
  }
  .perm-trigger {
    min-width: 44px;
    min-height: 44px;
    gap: 4px;
    padding: 0 8px;
    border-radius: 12px;
    font-size: 11px;
    white-space: nowrap;
  }
  .perm-trigger > svg:first-child { width: 13px; height: 13px; flex: 0 0 auto; }
  .perm-label { overflow: hidden; text-overflow: ellipsis; }
  .perm-menu {
    bottom: calc(100% + 7px);
    left: -8px;
    width: min(250px, calc(100vw - 40px));
    padding: 5px;
    border-color: var(--border-light);
    border-radius: 12px;
    box-shadow: var(--shadow-lg);
  }
  .perm-menu-item { min-height: 48px; padding: 7px 9px; border-radius: 8px; }
  .perm-menu-copy small { margin-top: 2px; font-size: 10px; }
  .input-meta {
    grid-column: 1 / 5;
    grid-row: 1;
    align-self: center;
    justify-self: end;
    max-width: calc(100% - 112px);
    gap: 5px;
    margin-right: 12px;
    overflow: hidden;
  }
  .input-meta .model-pill {
    height: 25px;
    max-width: 100px;
    gap: 4px;
    padding: 0 7px;
    border-radius: 7px;
    font-size: 10px;
  }
  .input-meta .model-pill svg { width: 12px; height: 12px; }
  .ctx-indicator {
    height: 25px;
    flex: 0 0 auto;
    gap: 4px;
    padding: 0 4px;
    font-size: 9px;
    white-space: nowrap;
  }
  .ctx-indicator svg { width: 12px; height: 12px; }

  .input-actions {
    grid-column: 3;
    grid-row: 2;
    align-self: end;
    justify-self: end;
    position: relative;
    display: grid;
    place-items: center;
    gap: 0;
    padding: 0 2px 2px 0;
  }
  .action-btn {
    position: relative;
    isolation: isolate;
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: transparent;
    color: var(--bg);
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    transition: transform 150ms ease-out, opacity 150ms ease-out;
  }
  .action-btn::before {
    content: '';
    position: absolute;
    inset: 6px;
    z-index: -1;
    border-radius: 50%;
    background: var(--accent);
    transition: background 150ms ease-out;
  }
  .action-btn:active:not(:disabled) { transform: scale(.92); }
  .action-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .send-btn:hover:not(:disabled), .stop-btn:hover:not(:disabled) { background: transparent; }
  .send-btn:disabled, .stop-btn:disabled { background: transparent; color: var(--bg); opacity: .35; }
  .stop-btn.escalated { background: transparent; animation: none; }
  .stop-btn.escalated::before { background: var(--error); }
  .send-btn > svg { width: 16px; height: 16px; }
  .stop-btn > svg { width: 20px; height: 20px; }
  .input-actions > .action-btn > svg { animation: composer-symbol-in 180ms ease-out; }
  .stop-error-hint {
    position: absolute;
    right: 0;
    bottom: calc(100% + 7px);
    width: max-content;
    max-width: calc(100vw - 40px);
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    box-shadow: var(--shadow-md);
  }
}
@keyframes composer-symbol-in {
  from { opacity: 0; transform: scale(.72); }
  to { opacity: 1; transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .chat-input-container, .action-btn, .action-btn::before { transition: none; }
  .input-actions > .action-btn > svg { animation: none; }
  .action-btn:active:not(:disabled) { transform: none; }
  .session-history-spinner { animation-duration: 1.8s; }
  .request-deep-link-target { animation: none; outline: 2px solid var(--warning); }
}

.personal-scope-switcher { margin:0; }
</style>

<style scoped>
.find-tabs{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:3px 10px;font-size:12px}
.find-tabs button{color:inherit;background:none;border:0;padding:6px 5px;cursor:pointer;border-radius:6px}
.find-tabs button[aria-pressed=true]{background:#3478ef20;color:#3979e9}
.followup-queue {
  pointer-events:auto; max-height: 9rem; overflow-y: auto; padding: 4px 10px; margin-bottom: 5px;
  background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 14px; font-size: 13px;
}
.queue-line { display:flex; align-items:center; gap:6px; min-height:34px }
.queue-content { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.followup-queue button, .steer-btn {
  font:inherit; font-size:13px; border:none; background:none; color:var(--accent);
  min-width:32px; min-height:32px; padding:4px; cursor:pointer; white-space:nowrap;
}
.followup-queue button:disabled, .steer-btn:disabled { opacity:.5; cursor:default }
.followup-queue .queue-cancel { font-size:18px; color:var(--fg-secondary) }

.team-bound-notice { pointer-events: auto; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 8px 16px; border: 1px solid var(--border); border-radius: 12px; color: var(--fg); background: var(--surface); }
.input-actions .send-btn.queue-action { width:auto; min-width:unset; padding:0 10px; border-radius:16px; white-space:nowrap; font-weight:600; font-size:12px }
.sync-state, .draft-copies { pointer-events:auto; max-width:100%; background:var(--surface); color:var(--fg-secondary); border-radius:10px; padding:6px 12px; font-size:12px; overflow-wrap:anywhere }
.sync-state button, .draft-copies button { cursor:pointer; border:0; background:none; color:var(--accent); font:inherit }
.draft-copies summary { cursor:pointer }
.draft-copies { max-height: 10rem; overflow: auto; font-size: 13px; padding: 6px 12px }
.draft-copies pre { white-space: pre-wrap; overflow-wrap: anywhere }
.message-delivery { display: block; margin-top: 4px; color: var(--muted); font-size: 11px; text-align: end; }

.session-timeline-entry { display: contents; }
.read-divider{position:absolute;right:8px;top:0;color:var(--accent);background:var(--bg);font-size:11px;padding:0 5px;border-top:1px solid currentColor;pointer-events:none;transform:translateY(-80%)}
.session-timeline-entry.reading-start{display:block;position:relative;min-width:0}
.session-timeline-entry.reading-start .recap + .read-divider{position:relative;float:right;transform:none;right:0}
.tool-visibility-hint { display: block; margin-top: 4px; font-size: 11px; color: var(--fg-tertiary); }
.tool-visibility-switch { flex-shrink: 0; width: 36px; height: 22px; border-radius: 12px; background: var(--border); padding: 3px; }
.tool-visibility-switch::after { content: ''; display: block; width: 16px; height: 16px; border-radius: 50%; background: white; transition: transform .15s; }
.tool-visibility-switch.enabled { background: var(--accent); }
.tool-visibility-switch.enabled::after { transform: translateX(14px); }
.mobile-history-feedback { display: flex; justify-content: center; gap: 8px; align-items: center; font-size: 11px; color: var(--fg-tertiary); }
.mobile-history-feedback button { color: var(--accent); background: none; border: 0; min-height: 36px; cursor: pointer; }

.session-search-toggle { flex:0 0 auto; margin-left:auto; padding:4px; border:0; background:none; color:var(--fg-tertiary); cursor:pointer; }
.session-search-toggle svg { width:14px; height:14px; fill:none; stroke:currentColor; stroke-width:1.5; }
.session-browser-search { padding:4px 10px 8px; }
.session-browser-search input { width:100%; padding:9px; border:1px solid var(--border-light); border-radius:6px; background:var(--bg); color:var(--fg); font:12px var(--font-body); }
.team-return-banner { display: flex; align-items: center; flex: none; min-height: 44px; padding: 0 16px; border-bottom: 1px solid var(--border); background: var(--surface); color: var(--accent); font-weight: 600; text-decoration: none; }
.team-return-banner:hover { text-decoration: underline; }
.invocation-hint{pointer-events:auto;font-size:12px;color:var(--fg-secondary);margin:0 12px 6px;overflow-wrap:anywhere}.invocation-hint button{background:none;border:0;color:var(--accent);cursor:pointer}
.chat-messages > .session-message-row { width:100%; max-width:none; align-self:stretch; }

.session-message-row { display:flex; gap:11px; width:100%; min-width:0; align-self:stretch; }
.message-avatar { width:27px; height:27px; flex:0 0 27px; display:grid; place-items:center; border:1px solid var(--border-light); border-radius:50%; color:var(--accent); background:var(--accent-muted); font-size:11px; }
.message-avatar.agent { border-radius:7px; color:var(--fg); background:var(--surface-active); font-family:var(--font-mono); }
.message-body { flex:1; min-width:0; }
.message-byline { margin:1px 0 8px; color:var(--fg); font:550 12px/1.5 var(--font-body); }
.session-message-row.member { justify-content:flex-end; }
.session-message-row.member .message-body { flex:0 1 auto; min-width:0; max-width:85%; }
.session-message-row.member:focus { outline:none; }
.session-message-row.member :deep(.msg-user) { max-width:100%; width:fit-content; margin-left:auto; box-sizing:border-box; color:var(--fg); background:var(--accent-muted); border:0; border-radius:12px 12px 3px 12px; padding:13px 17px; font-size:14px; line-height:1.8; }
.session-message-row.member :deep(.msg-toggle) { color:var(--fg-secondary); }
.session-message-row.member :deep(.msg-user.collapsed .msg-text::after) { background:linear-gradient(transparent,var(--accent-muted)); }
.session-message-row.member.prompt-return-highlight :deep(.msg-user) { outline:2px solid var(--accent); outline-offset:4px; }
:deep(.block-role) { display:none; }
:deep(.agent-body) { font-size:13px; line-height:1.85; }
@media(max-width:768px) {
  /* The parent supplies 12px; reduce only tool → assistant transitions to 8px. */
  .session-message-row.tool-followup { margin-top: -4px; }
  .message-byline { margin: 0 0 4px; }
  .session-message-row {gap:8px} :deep(.agent-body) {font-size:12px}
  .session-message-row.member .message-body { max-width:calc(100% - 15px); }
  .session-message-row.member :deep(.msg-user) { background:var(--user-bubble); color:#fff; border-radius:16px 16px 4px 16px; padding:10px 14px; font-size:15px; line-height:1.5; }
  .session-message-row.member :deep(.msg-toggle) { color:rgba(255,255,255,.85); }
  .session-message-row.member :deep(.msg-user.collapsed .msg-text::after) { background:linear-gradient(transparent,var(--user-bubble)); }
}

@media(min-width:769px) { .session-toolbar-back { display:none; } }
</style>

<style scoped>
.input-meta:has(.dsh-model-settings) { min-width:0; }
@media (max-width:640px) {
  .input-meta:has(.dsh-model-settings) { max-width:calc(100% - 112px); }
  .input-meta:has(.dsh-model-settings) .ctx-indicator { display:none; }
}
</style>

<style scoped>
.session-forks { padding: 6px 16px; border-bottom: 1px solid var(--border); font-size: 12px; min-width: 0; }
.fork-links { display: flex; gap: 16px; overflow-x: auto; }
.fork-links button, .reply-partial button { color: var(--accent); cursor: pointer; background: transparent; border: 0; padding: 4px 0; font: inherit; white-space: nowrap; }
.fork-links span { color: var(--fg-secondary); }
.session-forks p { margin: 3px 0; color: var(--warning, #b46a13); }
.reply-partial button:disabled { opacity: .55; cursor: wait; }
.reply-spacer, .chat-messages > [data-window-row] { flex-shrink:0 }
.chat-messages > .reply-message-entry[data-window-row] { display:flex; flex-direction:column; align-items:stretch; gap:inherit; max-width:none }
.reply-message-entry{display:contents}.unified-reply{width:100%;min-width:0;align-self:stretch;display:flex;flex-direction:column;gap:14px;font-size:15px;line-height:1.75}.reply-identity{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;margin-bottom:2px}.reply-mark{display:grid;place-items:center;width:23px;height:23px;border-radius:7px;background:var(--accent-muted);color:var(--accent);font-size:12px}.reply-partial{font-size:12px;color:var(--fg-tertiary);margin:0}.unified-reply .message-body{width:100%}.unified-reply :deep(.agent-body),.unified-reply :deep(.markdown-content){font-size:15px;line-height:1.75}.unified-reply :deep(.agent-block){animation:none}.unified-reply :deep(.md-prose p){margin:0 0 14px}.unified-reply :deep(.md-prose p:last-child){margin-bottom:0}.unified-reply .turn-group-header{margin:0}.unified-reply .turn-group-header:empty{display:none}.unified-reply :deep(.reply-footer){margin-top:8px}.unified-reply + .reply-message-entry{margin-top:12px}@media(max-width:768px){.unified-reply{line-height:1.65}.unified-reply :deep(.agent-body),.unified-reply :deep(.markdown-content){font-size:15px;line-height:1.65}}
</style>

<style scoped>.scroll-to-bottom.has-unread{width:auto;min-width:90px;border-radius:20px;gap:6px;padding:0 12px;font-size:12px;min-height:40px}.handoff-permission-note { display: block; padding: 8px 12px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
</style>
