<template>
  <aside
    ref="root"
    class="personal-session-browser"
    @keydown.esc="closeWithEscape"
  >
    <header>
      <div>
        <h3> {{ t('nav.sessions') }} </h3>
        <small v-if="pendingSummary" role="status">{{ t(error ? 'workspace.session_list_load_failed' : 'session.loading_list') }}</small>
        <small v-else>{{ t('session.count_summary', {total:scopedSessions.length, running:scopedSessions.filter(item => ['running','busy','retry'].includes(item.status)).length}) }}</small>
      </div>
      <button
        :aria-label="t('session.new_session')"
        @click="
          newProject = null;
          newOpen = true;
        "
      >
        ＋
      </button>
    </header>
    <SessionScopeSwitcher
      :model-value="{ type: 'personal' }"
      :teams="teams"
      @update:model-value="emit('update:scope', $event)"
    />
    <div class="filters">
      <div v-if="personalHosts.length || host" class="filter-wrap host-filter-popover">
        <button
          ref="hostFilterTrigger"
          type="button"
          class="filter-trigger host-trigger"
          :aria-expanded="menu === 'host'"
          aria-controls="personal-session-host-filter"
          @click="toggleHostFilter"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="3" width="18" height="13" rx="2" />
            <path d="M8 21h8M12 16v5" /></svg
          ><span class="host-filter-copy"
            ><small>{{ t('session.host_filter_label') }}</small><span>{{ hostName(host) }}</span></span
          ><svg class="filter-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        <div v-if="menu === 'host'" id="personal-session-host-filter" class="filter-menu host-filter-menu">
          <input
            ref="hostFilterSearch"
            v-model="hostQuery"
            class="host-filter-search"
            type="search"
            :aria-label="t('session.host_filter_search')"
            :placeholder="t('session.host_filter_search')"
          />
          <div class="host-filter-options">
          <button
            v-for="item in hostOptions"
            :key="item.daemon_id"
            type="button"
            class="filter-option host-filter-option"
            :data-host-filter="item.daemon_id"
            :aria-pressed="host === item.daemon_id"
            @click="selectHostFilter(item.daemon_id)"
          >
            <i :class="['dot', { online: item.status === 'online' }]" aria-hidden="true"></i>
            <span class="host-filter-copy"><span>{{ hostName(item.daemon_id) }}</span>
              <small>{{ item.daemon_id ? `${item.status === 'online' ? t('dashboard.online') : t('dashboard.offline')} · ${item.daemon_id}` : t('session.host_filter_all_hint') }}</small>
            </span>
            <span v-if="!pendingSummary" class="filter-count">{{ item.count }}</span>
            <span class="host-filter-check" aria-hidden="true">{{ host === item.daemon_id ? '✓' : '' }}</span>
          </button>
          <p v-if="!hostOptions.length" class="host-filter-empty">{{ t('session.host_filter_no_match') }}</p>
          </div>
        </div>
      </div>
      <div v-if="browserSessions.length" class="filter-wrap agent-filter-popover">
        <button
          type="button"
          class="filter-trigger"
          aria-haspopup="menu"
          :aria-expanded="menu === 'agent'"
          @click="menu = menu === 'agent' ? '' : 'agent'"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" /></svg
          ><span class="filter-trigger-label">{{ agentLabel(agent) }}（{{ agentCount(agent) }}）</span>
          <svg class="filter-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        <div v-if="menu === 'agent'" class="filter-menu" role="menu" :aria-label="t('session.agent_filter_label')">
          <button
            v-for="item in agentOptions"
            :key="item"
            type="button"
            class="filter-option"
            role="menuitemradio"
            :aria-checked="agent === item"
            @click="
              agent = item;
              menu = '';
            "
          >
            <svg class="filter-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10"/></svg>
            <span class="filter-option-label">{{ agentLabel(item) }}</span>
            <span class="filter-count">{{
              agentCount(item)
            }}</span>
          </button>
        </div>
      </div>
    </div>
    <div class="presence">
      <i
        :class="[
          'dot',
          { online: scopedHosts.some((item) => item.status === 'online') },
        ]"
      ></i
      ><span
        >{{ scopedHosts.filter((item) => item.status === "online").length }} /
        {{ t('workspace.online_hosts_count', {count:scopedHosts.length}) }}</span
      ><button :aria-label="t('workspace.search_sessions')" @click="searchOpen = !searchOpen">
        ⌕
      </button>
    </div>
    <input
      v-if="searchOpen"
      v-model="query"
      class="search"
      :aria-label="t('workspace.search_loaded_sessions')"
      :placeholder="t('workspace.search_loaded_sessions')"
    />
    <nav class="list" :aria-label="t('workspace.personal_session_list')" v-on="interaction">
      <button
        v-if="archived"
        class="archive"
        @click="archived = false"
      > {{ t('workspace.back_to_sessions') }} </button>
      <template v-for="item in entries" :key="item.kind + '/' + (item.kind === 'session' ? item.session_id : item.id)">
        <div v-if="item.kind === 'inProgress'" class="project-label progress-heading">
          {{ t('session.in_progress_group') }} · {{ item.count }}
        </div>
        <div v-else-if="item.kind === 'projectsLabel'" class="project-label">
          <span> {{ t('workspace.projects') }} </span><CreateProjectControl @created="load" />
        </div>
        <div
          v-else-if="item.kind === 'project'"
          class="project-heading"
          :draggable="item.id !== 'ungrouped'"
          @dragstart="dragProject = item.id"
          @dragover.prevent
          @drop.prevent="dropGroup(item.id)"
        >
          <button
            :aria-expanded="!collapsed[item.id]"
            @click="collapsed[item.id] = !collapsed[item.id]"
          >
            <svg viewBox="0 0 24 24">
              <path
                :d="collapsed[item.id] ? 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' : 'M3 10V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2M4 10h17l-3 10H2z'"
              /></svg
            >{{ item.name }} <small v-if="!pendingSummary">{{ item.count }}</small></button
          ><button
            v-if="item.id !== 'ungrouped'"
            :aria-label="t('workspace.project_actions')"
            @click="projectMenu = projectMenu === item.id ? '' : item.id"
          >
            ···
          </button>
          <div v-if="projectMenu === item.id" class="project-menu">
            <button
              @click="
                newProject = item.id;
                newOpen = true;
                projectMenu = '';
              "
            > {{ t('workspace.create_in_project') }} </button>
            <button @click="renameGroup(item.id)"> {{ t('workspace.rename') }} </button>
            <button @click="shiftGroup(item.id, -1)"> {{ t('workspace.move_up') }} </button>
            <button @click="shiftGroup(item.id, 1)"> {{ t('workspace.move_down') }} </button>
            <button v-if="item.can_delete" class="danger" @click="confirmProjectDeletion(item.id)">{{ t('workspace.delete_project') }}</button>
          </div>
        </div>
        <div
          v-else-if="item.kind === 'session'"
          class="session-row"
          :data-session-row="item.session_id"
          :data-in-progress="item.__inProgress ? '' : undefined"
          :draggable="!item.__inProgress"
          @dragstart="dragSession = item.__inProgress ? '' : item.session_id"
          @dragend="dragSession = ''"
          @dragover.prevent
          @drop.stop.prevent="!item.__inProgress && dropSession(item.bucket, item.session_id)"
        >
          <button
            v-if="item.children?.length"
            class="fold"
            :aria-expanded="expanded[item.session_id]"
            @click="expanded[item.session_id] = !expanded[item.session_id]"
          >
            {{ expanded[item.session_id] ? "▾" : "▸" }}</button
          ><i
            :class="[
              'dot',
              { online: ['running', 'busy', 'retry'].includes(item.status) },
            ]"
          ></i>
          <RouterLink :to="{ path: `/session/${item.session_id}`, query: host ? { host } : {} }" @click.capture="guardLink($event, item.session_id)"
            ><strong
              ><SessionPinBadge v-if="item.pinned" /><input
                v-if="renamingId === item.session_id"
                v-model="renameInput"
                class="ss-rename-input"
                @click.stop.prevent
                @keydown.enter="finishRename(item.session_id)"
                @keydown.esc="cancelRename"
                @blur="finishRename(item.session_id)"
              /><template v-else>{{
                item.title || item.session_id.slice(0, 8)
              }}</template
              ><b v-if="item.new_badge_pending">NEW</b></strong
            ><small
              >{{ agentLabel(sessionAgent(item)) }} ·
              <template v-if="item.__inProgress">{{ t('session.status.' + displayStatus(item)) }} · <span v-if="!host">{{ hostName(item.daemon_id) }} · </span></template>
              {{
                formatTime(item.last_activity_at || item.created_at)
              }}</small
            ></RouterLink
          >
          <SessionActions
            :session="item"
            :projects="projects"
            :archived-view="archived"
            :can-act="canAct"
            @menu-state="holdMenu"
            @startRename="startRename"
            @deleted="removeSession"
            @moved="updateProject"
            @archived="updateArchive"
            @pinned="updatePin"
          />
          <div v-if="expanded[item.session_id]" class="children">
            <RouterLink
              v-for="child in item.children"
              :key="child.agentId"
              @click.capture="guardLink($event, item.session_id, child.agentId)"
              :to="{ path: `/session/${item.session_id}`, query: { subagent: child.agentId, ...(host ? { host } : {}) } }"
              >↳ {{ child.title || child.agentId.slice(0, 8) }}</RouterLink
            >
          </div>
        </div>
        <button
          v-else-if="item.kind === 'loadMore'"
          class="archive"
          @click="loadBucket(item.id, cursors[item.id]!)"
        > {{ t('attention.load_more') }} </button>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="empty"> {{ t('common.loading') }} </p>
      <p v-else-if="!entries.some(item => item.kind === 'session') && !filtered.length" class="empty"> {{ t('workspace.no_filtered_sessions') }} </p>
      <button
        v-if="!archived"
        class="archive"
        @click="archived = true"
      > {{ t('team.task_filter.archived') }} <span v-if="!pendingSummary">{{ archivedCount }}</span>
      </button>
    </nav>
    <DeleteProjectAction v-if="deletingProject" :project="deletingProject" @close="deletingProject = null" @refresh="load" />
    <RenameProjectAction v-if="editingProject" :project="editingProject" @close="editingProject = null" @saved="load" />
    <NewSessionDialog
      v-if="newOpen"
      :daemons="daemons"
      :pre-selected-daemon-id="host"
      :project-id="newProject"
      @close="newOpen = false"
    />
  </aside>
</template>
<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch, toRefs } from "vue";
import { isInProgressStatus, useStableSessionEntries } from "../../composables/useStableSessionEntries";
import { useAuth } from "../../composables/useAuth";
import { getRelayOrigin } from "../../composables/useEnv";
import { useSessionBrowserFilters } from "../../composables/useSessionBrowserFilters";
import { useLocale } from "../../composables/useLocale";
import { agentDisplayName } from "../../utils/agentDisplay";
import SessionScopeSwitcher from "./SessionScopeSwitcher.vue";
import SessionActions from "../SessionActions.vue";
import SessionPinBadge from "../SessionPinBadge.vue";
import CreateProjectControl from "../CreateProjectControl.vue";
import DeleteProjectAction from "../DeleteProjectAction.vue";
import RenameProjectAction from "../RenameProjectAction.vue";
import NewSessionDialog from "../NewSessionDialog.vue";
import { useSessionRename } from "../../composables/useSessionRename";
import { useWebSocket } from "../../composables/useWebSocket";
import type { SessionScope } from "../../composables/useScopedSessionState";
import { listTeams } from "../../services/teamClient";
import type { TeamSummary } from "../../types/team";
import {
  listProjects,
  listOrganizedSessions,
  moveSession,
  reorderProjects,
  reorderSession,
  type SessionProject,
} from "../../services/sessionOrganization";
const root = ref<HTMLElement | null>(null);
const deletingProject = ref<SessionProject | null>(null);
const editingProject = ref<SessionProject | null>(null);
const hostFilterTrigger = ref<HTMLButtonElement | null>(null);
const hostFilterSearch = ref<HTMLInputElement | null>(null);
const { t } = useLocale();
const { user } = useAuth();
const accessScope = computed(() => JSON.stringify([getRelayOrigin() || location.origin, user?.value?.id ?? null]));
function closeMenus(event: MouseEvent) {
  if (!(event.target as HTMLElement).closest(".filter-wrap,.project-heading")) {
    menu.value = "";
    projectMenu.value = "";
  }
}
const emit = defineEmits<{ "update:scope": [scope: SessionScope] }>();
const { renamingId, renameInput, startRename, commitRename, cancelRename } =
    useSessionRename(),
  { connect, send, onEvent, connected } = useWebSocket();
const teams = ref<TeamSummary[]>([]),
  projects = ref<SessionProject[]>([]),
  daemons = ref<any[]>([]),
  sessionSnapshot = ref<any[] | null>(null),
  snapshotFresh = ref(false),
  denied = ref(new Set<string>()),
  buckets = ref<Record<string, any[]>>({}),
  cursors = ref<Record<string, string | null>>({}),
  revisions = ref<Record<string, number>>({}),
  collapsed = ref<Record<string, boolean>>({}),
  expanded = ref<Record<string, boolean>>({});
const { host, agent, query, archived, searchOpen } = toRefs(
  useSessionBrowserFilters(
    computed<SessionScope>(() => ({ type: "personal" })),
  ),
);
const hostQuery = ref(""),
  menu = ref(""),
  projectMenu = ref(""),
  archivedCount = ref(0),
  loading = ref(true),
  error = ref(""),
  newOpen = ref(false),
  newProject = ref<string | null>(null),
  dragProject = ref(""),
  dragSession = ref(""),
  orderRevision = ref(0),
  ungroupedCount = ref(0);
let generation = 0;
const cleanups: (() => void)[] = [];
function hostName(id: string) {
  const daemon = personalHosts.value.find((item) => item.daemon_id === id);
  return daemon?.daemon_alias || daemon?.alias || daemon?.hostname || id || t('session.host_filter_all');
}
async function toggleHostFilter() {
  menu.value = menu.value === "host" ? "" : "host";
  if (menu.value === "host") {
    hostQuery.value = "";
    await nextTick();
    hostFilterSearch.value?.focus();
  }
}
function selectHostFilter(id: string) {
  host.value = id;
  menu.value = "";
  hostFilterTrigger.value?.focus();
}
function closeWithEscape() {
  const wasHostMenu = menu.value === "host";
  menu.value = "";
  projectMenu.value = "";
  if (wasHostMenu) hostFilterTrigger.value?.focus();
}
function agentLabel(value: string) {
  return value ? agentDisplayName(value) : t('session.agent_filter_all');
}
function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString([], {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
}
function isPersonalRoot(row: any) {
  return row.session_id && !row.session_id.startsWith('pending-') && !row.is_subagent && !row.isSubagent
    && !row.team_id && !row.team_session_id && !row.share_id && !row.shared && !denied.value.has(row.session_id);
}
const allRows = computed(() => Object.values(buckets.value).flat().filter(isPersonalRoot));
const loadedById = computed(() => new Map(allRows.value.map(row => [row.session_id, row])));
// The organized list is paginated and host-scoped. Use the personal Relay
// snapshot for host options and counts so switching hosts never loses options.
const browserSessions = computed(() => (sessionSnapshot.value ?? allRows.value).filter(isPersonalRoot));
const currentById = computed(() => new Map(browserSessions.value.map(row => [row.session_id, row])));
const membership = computed(() => browserSessions.value.map(row => ({ ...loadedById.value.get(row.session_id), ...row })));
const scopedSessions = computed(() => browserSessions.value.filter(
  item => (!host.value || item.daemon_id === host.value) &&
    (archived.value ? !!item.archived_at : !item.archived_at),
));
function sessionAgent(item: any): string {
  const value = String(item.agent_type || item.agent || "claude-code");
  return value === "claude" ? "claude-code" : value;
}
function agentCount(value: string) {
  return scopedSessions.value.filter(item => !value || sessionAgent(item) === value).length;
}
const pendingSummary = computed(() =>
  !sessionSnapshot.value && !scopedSessions.value.length && (loading.value || !!error.value)
);
const agentOptions = computed(
  () =>
    [
      "",
      ...new Set(scopedSessions.value.map(sessionAgent)),
    ] as string[],
);
function matches(row: any) {
  return (!host.value || row.daemon_id === host.value) && (!agent.value || sessionAgent(row) === agent.value) &&
    `${row.title || ''} ${row.cwd || ''} ${row.session_id}`.toLowerCase().includes(query.value.trim().toLowerCase());
}
const filtered = computed(() => allRows.value.flatMap(row => {
  const current = currentById.value.get(row.session_id);
  if (archived.value) return row.archived_at && matches(row) ? [row] : [];
  if (!current || current.archived_at || row.archived_at) return [];
  const merged = { ...row, ...current, children: current.children ?? row.children };
  return matches(merged) ? [merged] : [];
}));
const personalHosts = computed(() => {
  const hosts = new Map<string, any>();
  for (const daemon of daemons.value) {
    hosts.set(daemon.daemon_id, { ...daemon, count: 0 });
  }
  for (const session of browserSessions.value) {
    if (!session.daemon_id) continue;
    let daemon = hosts.get(session.daemon_id);
    if (!daemon) {
      daemon = {
        daemon_id: session.daemon_id,
        daemon_alias: session.daemon_alias,
        hostname: session.hostname,
        status: session.daemon_online ? "online" : "offline",
        count: 0,
      };
      hosts.set(session.daemon_id, daemon);
    }
    daemon.count++;
  }
  return [...hosts.values()];
});
const hostOptions = computed(() =>
  [
    {
      daemon_id: "",
      hostname: t('session.host_filter_all'),
      count: browserSessions.value.length,
      status: personalHosts.value.some((item) => item.status === "online")
        ? "online"
        : "offline",
    },
    ...personalHosts.value,
  ].filter((item) =>
    `${item.daemon_alias || item.alias || ""} ${item.hostname} ${item.daemon_id}`
      .toLowerCase()
      .includes(hostQuery.value.trim().toLowerCase()),
  ),
);
const scopedHosts = computed(() =>
  personalHosts.value.filter((item) => !host.value || item.daemon_id === host.value),
);
const ordinaryEntries = computed(() => {
  const result: any[] = [];
  function addRows(bucket: string, rows: any[]) {
    for (const row of rows) result.push({ ...row, bucket, kind: 'session' });
    if (cursors.value[bucket]) result.push({ kind: 'loadMore', id: bucket });
  }
  if (archived.value) {
    addRows('archived', filtered.value);
    return result;
  }
  result.push({ kind: 'projectsLabel', id: 'projects' });
  const groups = [...projects.value, { id: 'ungrouped', name: t('workspace.ungrouped'), count: ungroupedCount.value }];
  for (const group of groups) {
    result.push({ kind: 'project', ...group });
    if (!collapsed.value[group.id]) addRows(group.id, filtered.value.filter(row => (row.project_id || 'ungrouped') === group.id));
  }
  return result;
});
const { entries, interaction, holdMenu, releaseInteraction } = useStableSessionEntries({
  scope: () => accessScope.value,
  viewKey: () => JSON.stringify([host.value, agent.value, query.value.trim().toLowerCase(), archived.value]),
  enabled: () => !archived.value && user?.value?.id != null,
  fresh: () => snapshotFresh.value && connected?.value !== false,
  entries: () => user?.value?.id == null ? [] : ordinaryEntries.value,
  sessions: () => membership.value,
  matches,
});
function displayStatus(row: any) {
  const offline = connected?.value === false || row.daemon_online === false;
  return offline && isInProgressStatus(row.status) ? 'disconnected' : row.status;
}
function canAct(id: string) {
  if (user?.value?.id == null || denied.value.has(id)) return false;
  const row = archived.value ? loadedById.value.get(id) : currentById.value.get(id);
  return !!row && !!row.archived_at === archived.value && matches(row);
}
function guardLink(event: MouseEvent, id: string, childId?: string) {
  const row = entries.value.find(entry => entry.kind === 'session' && entry.session_id === id);
  if (!canAct(id) || !row || (childId && !row.children?.some((child: any) => child.agentId === childId))) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (!(event.target instanceof HTMLInputElement)) releaseInteraction();
}
function finishRename(id: string) {
  if (renamingId.value !== id || !canAct(id)) return cancelRename();
  void commitRename((archived.value ? loadedById : currentById).value.get(id));
}
function removeSession(id: string) {
  denied.value.add(id);
  if (renamingId.value === id) cancelRename();
}
function updateProject(id: string, project: string | null) {
  const row = currentById.value.get(id);
  if (row) row.project_id = project;
  void load();
}
function updatePin(id: string, pinned: boolean) {
  const row = currentById.value.get(id);
  if (row) row.pinned = pinned;
  void load();
}
function updateArchive(id: string, archive: boolean) {
  for (const row of [currentById.value.get(id), loadedById.value.get(id)]) {
    if (row) row.archived_at = archive ? (row.archived_at || new Date().toISOString()) : null;
  }
  if (renamingId.value === id) cancelRename();
  void load();
}
async function loadBucket(bucket: string, cursor?: string) {
  const current = generation;
  const page = await listOrganizedSessions({
    bucket: bucket === "archived" ? undefined : bucket,
    view: archived.value ? "archived" : "active",
    daemonId: host.value || undefined,
    limit: bucket === "ungrouped" ? 30 : 5,
    cursor,
  });
  if (current !== generation) return;
  buckets.value[bucket] = cursor
    ? [
        ...(buckets.value[bucket] || []),
        ...page.sessions.filter(
          (item) =>
            !buckets.value[bucket]?.some(
              (old) => old.session_id === item.session_id,
            ),
        ),
      ]
    : page.sessions;
  cursors.value[bucket] = page.next_cursor;
  revisions.value[bucket] = page.revision;
}
async function load() {
  const current = ++generation;
  loading.value = true;
  error.value = "";
  try {
    const snapshot = await listProjects(host.value || undefined);
    if (current !== generation) return;
    projects.value = snapshot.projects;
    orderRevision.value = snapshot.project_order_revision;
    archivedCount.value = snapshot.archived_count;
    ungroupedCount.value = snapshot.ungrouped_count;
    await Promise.all(
      (archived.value
        ? ["archived"]
        : ["ungrouped", ...snapshot.projects.map((item) => item.id)]
      ).map((id) => loadBucket(id)),
    );
  } catch (failure) {
    if (current === generation)
      error.value = failure instanceof Error ? failure.message : t('workspace.load_failed');
  } finally {
    if (current === generation) loading.value = false;
  }
}
async function mutation(run: () => Promise<unknown>) {
  try {
    await run();
    await load();
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : t('workspace.operation_failed');
  }
}
function confirmProjectDeletion(id: string) {
  projectMenu.value = '';
  const project = projects.value.find(item => item.id === id);
  if (project?.can_delete) deletingProject.value = project;
}
function renameGroup(id: string) {
  editingProject.value = projects.value.find(item => item.id === id) || null;
  projectMenu.value = "";
}
async function shiftGroup(id: string, direction: number) {
  const ids = projects.value.map((item) => item.id),
    from = ids.indexOf(id),
    to = from + direction;
  projectMenu.value = "";
  if (to < 0 || to >= ids.length) return;
  [ids[from], ids[to]] = [ids[to]!, ids[from]!];
  await mutation(() => reorderProjects(ids, orderRevision.value));
}
async function dropGroup(id: string) {
  if (dragSession.value) {
    const session = dragSession.value;
    dragSession.value = "";
    if (!canAct(session)) return;
    await mutation(() => moveSession(session, id === "ungrouped" ? null : id));
  } else if (
    dragProject.value &&
    dragProject.value !== id &&
    id !== "ungrouped"
  ) {
    const ids = projects.value.map((item) => item.id),
      from = ids.indexOf(dragProject.value);
    if (from < 0) return;
    const moved = ids.splice(from, 1)[0]!;
    const to = ids.indexOf(id);
    if (to < 0) return;
    ids.splice(to, 0, moved);
    dragProject.value = "";
    await mutation(() => reorderProjects(ids, orderRevision.value));
  }
}
async function dropSession(bucket: string, before: string) {
  const id = dragSession.value;
  dragSession.value = "";
  if (!id || id === before || !canAct(id) || !canAct(before)) return;
  const item = allRows.value.find((row) => row.session_id === id);
  if ((item?.project_id || "ungrouped") !== bucket) {
    await mutation(() =>
      moveSession(id, bucket === "ungrouped" ? null : bucket),
    );
    return;
  }
  await mutation(() =>
    reorderSession(bucket, id, before, revisions.value[bucket] ?? 0),
  );
}
watch([host, archived], () => {
  buckets.value = {}; cursors.value = {};
  void load();
}, { flush: 'sync' });
watch(accessScope, () => {
  generation++;
  snapshotFresh.value = false;
  sessionSnapshot.value = null;
  denied.value.clear();
  buckets.value = {}; cursors.value = {}; projects.value = []; daemons.value = [];
  archivedCount.value = ungroupedCount.value = 0;
  cancelRename();
  if (user?.value?.id != null) {
    send({type: 'list_sessions'}); send({type: 'list_daemons'});
    void load();
  }
}, { flush: 'sync' });
watch(agentOptions, options => {
  if (sessionSnapshot.value && agent.value && !options.includes(agent.value)) agent.value = "";
});
onMounted(() => {
  document.addEventListener("click", closeMenus);
  connect();
  cleanups.push(
    onEvent("daemon_list", (message: any) => {
      daemons.value = (message.daemons || []).map((daemon: any) => ({
        ...daemon,
        status: (daemon.daemon_online ?? daemon.online ?? (daemon.status === "online"))
          ? "online" : "offline",
      }));
    }),
    onEvent("session_list", (message: any) => {
      if (message.daemon_id || !Array.isArray(message.sessions) || user?.value?.id == null) return;
      sessionSnapshot.value = message.sessions.filter(isPersonalRoot);
      snapshotFresh.value = true;
      if (renamingId.value && !canAct(renamingId.value)) cancelRename();
    }),
    onEvent("session_status", (message: any) => {
      if (!message.session_id || !message.status || message.resync || message.payload?.resync) return;
      for (const row of [currentById.value.get(message.session_id), loadedById.value.get(message.session_id)]) {
        if (!row) continue;
        row.status = message.status;
        if (message.last_activity_at) row.last_activity_at = message.last_activity_at;
      }
    }),
    onEvent("session_title_update", (message: any) => {
      const row = currentById.value.get(message.session_id);
      if (row && message.title) row.title = message.title;
    }),
    onEvent("session_pinned", (message: any) => {
      updatePin(message.session_id, message.pinned);
    }),
    onEvent("session_deleted", (message: any) => removeSession(message.session_id)),
    onEvent("error", (message: any) => {
      const readError = !message.operation || ['get_session_meta', 'replay'].includes(message.operation);
      if (readError && message.session_id && /forbidden|not.found|access.denied|unauthori[sz]ed/i.test(message.code || message.error || '')) removeSession(message.session_id);
    }),
    onEvent("daemon_status", (message: any) => {
      const daemon = daemons.value.find(item => item.daemon_id === message.daemon_id);
      if (daemon) daemon.status = message.status;
      for (const session of sessionSnapshot.value || []) {
        if (session.daemon_id === message.daemon_id) session.daemon_online = message.status === "online";
      }
    }),
  );
  for (const name of [
    "connection_restored",
    "session_organization_changed",
    "session_created",
    "session_discovered",
  ])
    cleanups.push(
      onEvent(name, (message: any) => {
        if (name === 'connection_restored') snapshotFresh.value = false;
        if (name === 'session_organization_changed' && message.session_id && typeof message.archived === 'boolean') {
          updateArchive(message.session_id, message.archived);
        } else if (name === 'session_organization_changed' && message.project_id !== undefined) {
          updateProject(message.session_id, message.project_id);
        } else void load();
        send({ type: "list_daemons" });
        send({ type: "list_sessions" });
      }),
    );
  send({ type: "list_daemons" });
  send({ type: "list_sessions" });
  void listTeams()
    .then((value) => (teams.value = value))
    .catch(() => {});
  void load();
});
onBeforeUnmount(() => {
  document.removeEventListener("click", closeMenus);
  generation++;
  cleanups.forEach((cleanup) => cleanup());
});
</script>
<style scoped>
.personal-session-browser {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  color: var(--fg);
  background: var(--surface);
}
header {
  height: 66px;
  min-height: 66px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid var(--border);
  box-sizing: border-box;
}
header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
header small {
  display: block;
  margin-top: 4px;
  font-size: 11px;
  color: var(--fg-tertiary);
}
header > button {
  width: 28px;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: 7px;
  color: var(--fg-secondary);
  background: none;
  cursor: pointer;
  font-size: 19px;
}
.filters {
  min-width: 0;
}
.filter-wrap {
  position: relative;
}
.host-filter-popover { padding: 10px 10px 0; }
.agent-filter-popover { padding: 8px 10px; border-bottom: 1px solid var(--sidebar-border); }
.filter-trigger {
  width: 100%;
  min-width: 0;
  height: 34px;
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--fg-secondary);
  text-align: center;
  cursor: pointer;
  transition: color .15s, border-color .15s, background .15s;
}
.filter-trigger:hover,
.filter-trigger[aria-expanded="true"] { border-color: var(--border-light); color: var(--fg); background: var(--surface-hover); }
.filter-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.host-trigger { height: 52px; text-align: left; }
.filter-trigger > svg { stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.filter-trigger-label { min-width: 0; overflow: hidden; font-size: 11.5px; font-weight: 600; line-height: 1; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
.filter-chevron { justify-self: end; transition: transform .15s ease; }
.filter-trigger[aria-expanded="true"] .filter-chevron { transform: rotate(180deg); }
svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  flex: none;
}
.project-menu {
  position: absolute;
  z-index: 30;
  top: 100%;
  left: 0;
  right: 0;
  padding: 5px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: 8px;
  box-shadow: var(--shadow-lg);
}
.project-menu button.danger { color: var(--error); }
.project-menu button {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 6px;
  border: 0;
  background: none;
  color: var(--fg);
  text-align: left;
  font: 11px var(--font-body);
  cursor: pointer;
}
.search {
  padding: 8px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 6px;
  font: 11px var(--font-body);
}
.filter-menu { position: absolute; z-index: 60; top: calc(100% - 3px); right: 10px; left: 10px; display: flex; flex-direction: column; gap: 2px; padding: 5px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-lg); }
.filter-option { width: 100%; min-width: 0; min-height: 34px; display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 6px 8px; overflow: hidden; border: 0; border-radius: var(--radius-sm); color: var(--fg-secondary); background: transparent; font: 12px/1.2 var(--font-body); text-align: left; cursor: pointer; }
.filter-option:hover,
.filter-option:focus-visible { color: var(--fg); background: var(--surface-hover); outline: none; }
.filter-option[aria-checked="true"] { color: var(--fg); background: var(--accent-muted); }
.filter-check { width: 14px; height: 14px; opacity: 0; stroke: var(--accent); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.filter-option[aria-checked="true"] .filter-check { opacity: 1; }
.filter-option-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.filter-count { min-width: 20px; color: var(--fg-tertiary); font: 10.5px/1 var(--font-mono); text-align: right; }
.host-filter-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.host-filter-copy > span,
.host-filter-copy > small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.host-filter-copy > span { color: var(--fg); font-size: 12px; }
.host-filter-copy > small { color: var(--fg-tertiary); font-size: 10px; font-weight: 400; }
.host-filter-menu { top: calc(100% + 5px); padding: 7px; }
.host-filter-search { width: 100%; min-width: 0; padding: 9px; border: 1px solid var(--border-light); border-radius: var(--radius-sm); background: var(--bg); color: var(--fg); font: 12px var(--font-body); }
.host-filter-search:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.host-filter-options { max-height: min(360px, 45dvh); overflow-y: auto; margin-top: 5px; }
.host-filter-option { grid-template-columns: 7px minmax(0, 1fr) auto 12px; min-height: 53px; }
.host-filter-option[aria-pressed="true"] { background: var(--accent-muted); }
.host-filter-option:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.host-filter-check { color: var(--accent); }
.host-filter-empty { padding: 20px 10px; color: var(--fg-secondary); text-align: center; font-size: 12px; }
.search {
  margin: 0 12px 8px;
}
.presence {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 9px 16px;
  color: var(--fg-tertiary);
  font-size: 10px;
}
.presence > span {
  flex: 1;
}
.presence button {
  width: 24px;
  height: 24px;
  color: inherit;
  border: 0;
  background: none;
  cursor: pointer;
}
.dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fg-tertiary);
  flex: none;
}
.dot.online {
  background: var(--success);
}
.list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0 8px 14px;
}
.project-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 3px 8px;
  color: var(--fg-tertiary);
  font-size: 10px;
}
.project-heading {
  position: relative;
  display: flex;
  align-items: center;
  padding: 7px 8px;
  gap: 8px;
}
.project-heading > button {
  display: flex;
  gap: 7px;
  align-items: center;
  border: 0;
  background: none;
  color: var(--fg-secondary);
  font: 11px var(--font-body);
  cursor: pointer;
}
.project-heading > button:first-child {
  flex: 1;
  text-align: left;
}
.project-heading small {
  font-size: 10px;
  color: var(--fg-tertiary);
}
.session-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 9px;
  border: 1px solid transparent;
  border-radius: 8px;
  margin-bottom: 2px;
}
.session-row:hover {
  background: var(--surface-hover);
}
.session-row > a {
  flex: 1;
  min-width: 0;
  text-decoration: none;
  color: var(--fg);
}
.session-row strong {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.session-row small {
  display: block;
  font-size: 10px;
  color: var(--fg-tertiary);
  margin-top: 4px;
}
.session-row b {
  font-size: 8px;
  color: var(--accent);
}
.fold {
  width: 12px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--fg-secondary);
  cursor: pointer;
}
.children {
  flex-basis: 100%;
  display: grid;
  padding-left: 23px;
  gap: 6px;
}
.children a {
  font-size: 11px;
  color: var(--fg-secondary);
  text-decoration: none;
}
.archive {
  display: flex;
  justify-content: space-between;
  width: 100%;
  padding: 12px 8px;
  border: 0;
  background: none;
  color: var(--fg-secondary);
  font: 11px var(--font-body);
  cursor: pointer;
}
.empty {
  text-align: center;
  padding: 24px 8px;
  color: var(--fg-secondary);
  font-size: 12px;
}
.ss-rename-input {
  width: 100%;
  min-width: 0;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--accent);
  font: inherit;
}
.personal-session-browser {
  background: var(--bg-secondary);
}
.personal-session-browser > header > button {
  width: 32px;
  height: 32px;
  color: var(--accent);
  background: var(--surface);
}
.session-row strong {
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
}
.session-row small {
  font-size: 11px;
  line-height: 15px;
}
@media(max-width:768px) { .panel-head,header { padding-left:52px; } }
</style>
