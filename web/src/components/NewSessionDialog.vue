<template>
  <div class="modal-overlay new-session-overlay" @click.self="showDirectory ? showDirectory = false : $emit('close')">
    <DirectoryPicker v-if="showDirectory" :key="form.daemonId" :daemon-id="form.daemonId" :host-name="selectedDaemonName" :initial-path="form.cwd" :online="selectedHostOnline" @close="showDirectory = false" @select="selectDirectory" />
    <div v-else ref="panel" class="modal-dialog" role="dialog" aria-modal="true" :aria-label="t('new_session.title')" tabindex="-1" @keydown.esc.stop.prevent="$emit('close')" @keydown.tab="trapFocus">
      <div class="mobile-sheet-handle" aria-hidden="true"></div>
      <div class="modal-header">
        <h2 class="modal-title">{{ t('new_session.title') }}</h2>
        <button class="modal-close" :disabled="creating" @click="$emit('close')" :title="t('common.close')">
          <span class="mobile-close-label">{{ t('common.cancel') }}</span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      </div>
        <div :class="['quota-banner desktop-quota', { reached: sessionQuotaReached, over: concurrentSessions?.over_limit }]" role="status">
          <span>{{ t(concurrentSessions?.limit!=null?'sync.title':'quota.concurrent_sessions') }}</span>
          <strong v-if="concurrentSessions">{{ concurrentSessions.used + (concurrentSessions.reserved || 0) }}/{{ concurrentSessions.limit ?? '∞' }}</strong>
          <span v-else>{{ t(quotaLoading ? 'common.loading' : 'quota.load_failed') }}</span>
          <button v-if="quotaLoadFailed" class="quota-retry" :disabled="quotaLoading" @click="refreshQuota">{{ t('directory.retry') }}</button>
          <SessionSyncControl origin="form" />
          <span v-if="sessionQuotaReached" role="alert">{{ t('sync.newLimit') }}</span>
        </div>
      <!-- Keep Teleport anchors out of the sibling list Vue patches when the form is replaced. -->
      <div ref="menuHost" class="creation-menu-host"></div>
      <div v-if="currentRequestId" class="modal-body" role="status">
        <h3>{{ t(creating ? (checking ? 'new_session.checking' : 'new_session.creating') : 'new_session.result_pending') }}</h3>
        <p>{{ selectedDaemonName }} · {{ t('new_session.result_hint') }}</p>
        <div class="modal-footer">
          <button class="btn btn-cancel" :disabled="creating" @click="forgetRequest">{{ t('new_session.separate') }}</button>
          <button class="btn btn-start" :disabled="creating" @click="checkResult">{{ t('new_session.check_result') }}</button>
        </div>
      </div>
      <div v-else class="modal-body">
        <div v-if="failure" ref="failurePanel" class="modal-error visible" role="alert" tabindex="-1">
          <svg class="err-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
          <div class="err-body">
            <div class="err-title">{{ t('new_session.error_title', { host: selectedDaemonName }) }}</div>
            <div class="err-desc">{{ t('new_session.failed_' + failure.kind + '_desc', failure.params) }}</div>
            <div class="err-advice">
              {{ t('new_session.advice_' + failure.kind) }}
              <span v-if="cwdInUse && supportsWorktree">{{ t('new_session.suggest_worktree') }}</span>
            </div>
            <label v-if="cwdInUse" class="advanced-option cwd-in-use-confirm">
              <input type="checkbox" v-model="form.force" />
              <span class="option-text">
                <span class="option-label">{{ t('new_session.force_create_label') }}</span>
                <span class="option-hint">{{ t('new_session.force_create_hint') }}</span>
              </span>
            </label>
            <details v-if="failure.detail" :key="failure.detail" class="err-detail">
              <summary>{{ t('new_session.failure_detail') }}</summary>
              <div>{{ failure.detail }}</div>
            </details>
          </div>
          <button type="button" class="err-close" :aria-label="t('common.close')" @click="hideError">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div v-if="recoveryChoices.length" class="form-group">
          <div class="field-label">{{ t('new_session.result_pending') }}</div>
          <button v-for="choice in recoveryChoices" :key="choice.key" type="button" class="btn" @click="selectRecovery(choice)">
            {{ choice.hostName }} · {{ availableProjects.find(project => project.id === choice.project)?.name || choice.project || t('workspace.ungrouped') }}
          </button>
        </div>
        <div class="creation-destination">
        <div class="creation-host">
        <!-- Host Selector -->
        <div class="field-label">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="20" rx="3"/><path d="M7 2v20"/></svg>
          {{ t('new_session.select_host') }}
        </div>
        <button class="host-summary" :aria-expanded="showHosts" @click="showHosts = !showHosts">
          <span>{{ selectedDaemonName }}</span><span :class="selectedHostOnline ? 'host-online' : 'host-unavailable'">{{ form.daemonId ? t(selectedHostOnline ? 'dashboard.online' : 'directory.error.daemon_offline') : t('new_session.select_host') }} ⌄</span>
        </button>
        </div>
        <div class="mobile-create-project">
          <div class="field-label">{{ t('mobile.new_session_project') }}</div>
          <ActionSelect :teleport-to="menuHost"><select v-model="selectedProjectId" :disabled="creating" :aria-label="t('mobile.new_session_project')">
            <option value="">{{ t('workspace.ungrouped') }}</option>
            <option v-if="selectedProjectId && !availableProjects.some(project => project.id === selectedProjectId)" :value="selectedProjectId">{{ t('mobile.new_session_current_project') }}</option>
            <option v-for="project in availableProjects" :key="project.id" :value="project.id">{{ project.name }}</option>
          </select></ActionSelect>
        </div>
        </div>
        <div v-show="showHosts || !form.daemonId" class="host-selector">
          <div v-if="!daemons || daemons.length === 0" class="host-empty">{{ t('new_session.no_hosts') }}</div>
          <button v-for="d in daemons" :key="d.daemon_id" type="button" :disabled="!d.daemon_online" :aria-pressed="form.daemonId === d.daemon_id"
            :class="['host-option', { selected: form.daemonId === d.daemon_id, disabled: !d.daemon_online }]"
            @click="selectHost(d)">
            <div class="host-radio"></div>
            <div class="host-icon">
              <svg v-if="d.daemon_online" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><circle cx="6" cy="6" r="1" fill="currentColor"/><circle cx="6" cy="18" r="1" fill="currentColor"/></svg>
            </div>
            <div class="host-info">
              <div class="host-name">
                {{ d.daemon_alias || d.hostname || d.daemon_id?.slice(0, 8) }}
                <span v-if="d.daemon_alias" class="host-alias-tag">{{ t('dashboard.alias_badge') }}</span>
              </div>
              <div class="host-meta">{{ d.ip && d.ip !== 'unknown' ? d.ip + ' · ' : '' }}{{ d.os || 'unknown' }}</div>
            </div>
            <div class="host-status">
              <span :class="['chip', d.daemon_online ? 'chip-online' : 'chip-offline']">{{ d.daemon_online ? t('dashboard.online') : t('dashboard.offline') + ' · ' + t('common.unavailable') }}</span>
            </div>
          </button>
        </div>

        <!-- Agent Type Pills -->
        <div :class="['quota-banner mobile-quota', { reached: sessionQuotaReached, over: concurrentSessions?.over_limit }]" role="status">
          <span>{{ t(concurrentSessions?.limit!=null?'sync.title':'quota.concurrent_sessions') }}</span>
          <strong v-if="concurrentSessions">{{ concurrentSessions.used + (concurrentSessions.reserved || 0) }}/{{ concurrentSessions.limit ?? '∞' }}</strong>
          <span v-else>{{ t(quotaLoading ? 'common.loading' : 'quota.load_failed') }}</span>
          <button v-if="quotaLoadFailed" class="quota-retry" :disabled="quotaLoading" @click="refreshQuota">{{ t('directory.retry') }}</button>
          <SessionSyncControl origin="form" />
          <span v-if="sessionQuotaReached" role="alert">{{ t('sync.newLimit') }}</span>
        </div>
        <div class="field-label">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 000 20 14.5 14.5 0 000-20"/><path d="M2 12h20"/></svg>
          {{ t('new_session.agent_label') }}
        </div>
        <div class="agent-pills">
          <button :class="['agent-pill', { selected: form.agent === 'claude-code' }]" :aria-pressed="form.agent === 'claude-code'" @click="selectAgent('claude-code')"><WorkspaceIcon v-if="form.agent === 'claude-code'" name="check" />Claude Code</button>
          <button :class="['agent-pill', { selected: form.agent === 'codex' }]" :aria-pressed="form.agent === 'codex'" @click="selectAgent('codex')"><WorkspaceIcon v-if="form.agent === 'codex'" name="check" />Codex CLI</button>
          <button :class="['agent-pill', { selected: form.agent === 'opencode' }]" :aria-pressed="form.agent === 'opencode'" @click="selectAgent('opencode')"><WorkspaceIcon v-if="form.agent === 'opencode'" name="check" />OpenCode</button>
          <button :class="['agent-pill', { selected: form.agent === 'dsh' }]" :aria-pressed="form.agent === 'dsh'" @click="selectAgent('dsh')"><WorkspaceIcon v-if="form.agent === 'dsh'" name="check" />DeepSeek Harness</button>
          <button :class="['agent-pill', { selected: form.agent === 'zcode-managed' }]" :aria-pressed="form.agent === 'zcode-managed'" @click="selectAgent('zcode-managed')"><WorkspaceIcon v-if="form.agent === 'zcode-managed'" name="check" />ZCode Runtime</button>
        </div>

        <div v-if="form.agent === 'codex' && codexHomes.length > 1" class="form-group">
          <div class="field-label">{{ t('new_session.codex_account_label') }}</div>
          <ActionSelect :teleport-to="menuHost"><select v-model="form.codexHomeId" class="input-field" @change="selectCodexHome">
            <option v-for="home in codexHomes" :key="home.id" :value="home.id">
              {{ home.label }}{{ home.primary ? ` · ${t('new_session.codex_account_primary')}` : '' }}
            </option>
          </select></ActionSelect>
          <div class="field-hint">{{ t('new_session.codex_account_hint') }}</div>
        </div>

        <DSHCreationSettings v-if="form.agent === 'dsh'" :models="models" :model="form.model" :effort="form.effort"
          :permission="form.permission?.agent === 'dsh' ? form.permission.preset : ''"
          :presets="dshPermissionModes" :loaded="modelsLoaded" :disabled="creating" @change="updateDSHCreation" />
        <p v-if="form.agent === 'dsh' && dshCreationHint" class="field-hint" role="alert">
          {{ t(dshCreationHint) }}
          <button v-if="modelsLoaded" type="button" :disabled="creating" @click="requestModels">{{ t('new_session.dsh_retry') }}</button>
        </p>
        <div class="configuration-grid">
        <!-- Model (dynamic: host's available models). All agents — including
             opencode — surface their models via list_models → model_list. -->
        <div v-if="form.agent !== 'dsh'" class="model-field">
          <div class="field-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
            {{ t('new_session.model_label') }}
          </div>
          <ActionSelect :teleport-to="menuHost"><select v-model="form.model" class="model-select">
            <option value="">{{ !modelsLoaded ? t('new_session.model_loading') : (models.length ? t('new_session.model_default') : t('new_session.model_none')) }}</option>
            <option v-for="m in models" :key="m.alias" :value="m.alias">{{ m.name }}</option>
          </select></ActionSelect>
        </div>

        <div v-if="form.agent === 'codex'" class="form-group codex-effort-field">
          <div class="field-label">{{ t('session.effort_level') }}</div>
          <ActionSelect :teleport-to="menuHost"><select v-model="form.effort" class="input-field" :disabled="!effortOptions.length" :aria-label="t('session.effort_level')">
            <option value="">{{ t('workspace.follow_host_effort') }}</option>
            <option v-for="effort in effortOptions" :key="effort" :value="effort">{{ effortLabel(effort) }}</option>
          </select></ActionSelect>
          <p class="field-hint">{{ t(effortOptions.length ? 'workspace.effort_capability_hint' : 'workspace.effort_unavailable') }}</p>
        </div>

        <!-- Working Directory -->
        <div class="form-group cwd-field">
          <div class="field-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>
            {{ t('new_session.cwd_label') }}
          </div>
          <div class="dir-input">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>
            <input type="text" v-model="form.cwd" :placeholder="t('new_session.cwd_placeholder')" />
            <button class="browse-directory" :disabled="!selectedHostOnline || creating" @click="showDirectory = true" :aria-label="t('directory.browse')">▱ <span>{{ t('directory.browse') }}</span></button>
          </div>
        </div>

        <!-- Agent-specific native permission configuration -->
        <div v-if="form.agent === 'claude-code' || form.agent === 'codex'" class="form-group permission-field">
          <div class="field-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            {{ t('new_session.permission_label') }}
          </div>
          <ActionSelect :teleport-to="menuHost"><select v-model="permissionValue" class="input-field">
            <option v-for="option in creationPermissionOptions" :key="option.value" :value="option.value" :disabled="option.disabled">
              {{ t(option.titleKey) }} — {{ t(option.descriptionKey) }}
            </option>
          </select></ActionSelect>
          <div v-if="codexPermission?.preset === 'custom'" class="permission-custom-grid">
            <ActionSelect :teleport-to="menuHost"><select v-model="codexPermission.approval_policy" class="input-field">
              <option v-for="policy in creationCapabilities?.approval_policies || ['on-request','untrusted','never']" :key="policy" :value="policy">{{ policy }}</option>
            </select></ActionSelect>
            <ActionSelect :teleport-to="menuHost"><select v-model="codexPermission.sandbox_mode" class="input-field">
              <option v-for="sandbox in creationCapabilities?.sandbox_modes || ['read-only','workspace-write','danger-full-access']" :key="sandbox" :value="sandbox">{{ sandbox }}</option>
            </select></ActionSelect>
          </div>
        </div>

        </div>

        <p v-if="form.agent==='codex' && (creationCapabilities?.supported===false || codexConfigUnavailable)" class="field-hint" role="alert">{{ t('new_session.remote_permission_denied') }}</p>
        <p v-else-if="form.agent==='codex' && modelsLoaded && !creationCapabilities" class="field-hint">{{ t('new_session.legacy_capabilities') }}</p>
        <!-- Initial Prompt -->
        <div class="form-group">
          <div class="field-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
            {{ t('new_session.prompt_label') }}
          </div>
          <textarea class="prompt-area" v-model="form.prompt" :placeholder="t('new_session.prompt_placeholder')" maxlength="500" @input="updateCharCount" />
          <div class="char-count">{{ charCount }} / 500</div>
        </div>

        <!-- Advanced Options (Scheme A/C/D) -->
        <div class="advanced-section">
          <button type="button" class="advanced-toggle" @click="showAdvanced = !showAdvanced">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
              :style="{ transform: showAdvanced ? 'rotate(90deg)' : 'rotate(0)', transition: 'transform 0.15s' }">
              <path d="M9 18l6-6-6-6"/>
            </svg>
            {{ t('new_session.advanced_options') }}
          </button>
          <div v-if="showAdvanced" class="advanced-body">
            <label class="advanced-option">
              <input type="checkbox" v-model="form.autoCreateDir" />
              <span class="option-text">
                <span class="option-label">{{ t('new_session.option_auto_create_dir') }}</span>
                <span class="option-hint">{{ t('new_session.option_auto_create_dir_hint') }}</span>
              </span>
            </label>
            <label class="advanced-option">
              <input type="checkbox" v-model="form.worktree" :disabled="!supportsWorktree" />
              <span class="option-text">
                <span class="option-label">{{ t('new_session.option_worktree') }}</span>
                <span class="option-hint">{{ t('new_session.option_worktree_hint') }}</span>
              </span>
            </label>
          </div>
        </div>

        <!-- Footer Actions -->
        <div class="modal-footer">
          <button class="btn btn-cancel" :disabled="creating" @click="$emit('close')">{{ t('common.cancel') }}</button>
          <button class="btn btn-start" :disabled="!canStart || creating || sessionQuotaReached" @click="startSession">
            <span class="btn-content">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
              {{ t('new_session.start_btn') }}
            </span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import WorkspaceIcon from './WorkspaceIcon.vue'
import DSHCreationSettings from './DSHCreationSettings.vue'
import { listProjects, type SessionProject } from '../services/sessionOrganization'
import { useResponsiveLayout } from '../composables/useResponsiveLayout'
import ActionSelect from './ActionSelect.vue'
import { ref, reactive, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { usePanelFocus } from '../composables/usePanelFocus'
const { panel, trapFocus } = usePanelFocus()
import DirectoryPicker from './DirectoryPicker.vue'
import { useAuth } from '../composables/useAuth'
import { useRouter } from 'vue-router'
import { useWebSocket } from '../composables/useWebSocket'
import { useLocale } from '../composables/useLocale'
import SessionSyncControl from './session/SessionSyncControl.vue'
import { useQuota } from '../composables/useQuota'
import { getRelayWs } from '../composables/useEnv'
import { agentDisplayName } from '../utils/agentDisplay'
import { createClientId } from '../utils/clientId'
import { defaultPermission, expandCodexPreset, permissionOptions, type AgentType, type ClaudeMode, type CodexPreset, type PermissionConfig } from '../types/permission'

const props = defineProps<{ daemons?: any[]; preSelectedDaemonId?: string; projectId?: string | null; projects?: Pick<SessionProject, 'id' | 'name'>[] }>()
const emit = defineEmits<{ close: [] }>()
const { isMobile } = useResponsiveLayout()
const selectedProjectId = ref(props.projectId || '')
const availableProjects = ref<Pick<SessionProject, 'id' | 'name'>[]>(props.projects || [])
watch(() => props.projects, value => { if (value) availableProjects.value = value })

const router = useRouter()
const { connect, send, onEvent, connected } = useWebSocket()
const { t } = useLocale()
const { concurrentSessions, quotaReached, applyQuotaPayload } = useQuota()
const { apiGetAuth, user } = useAuth()
const quotaLoading = ref(false)
const quotaLoadFailed = ref(false)
let quotaDisposed = false
async function refreshQuota() {
  if (quotaLoading.value) return
  const initial = concurrentSessions.value
  quotaLoading.value = true; quotaLoadFailed.value = false
  try {
    const { ok, data } = await apiGetAuth('/api/user/profile')
    if (quotaDisposed || concurrentSessions.value !== initial) return
    if (ok && data?.quota?.resources?.concurrent_sessions && data.quota.resources.bound_hosts) applyQuotaPayload(data)
    else quotaLoadFailed.value = true
  } catch {
    if (!quotaDisposed) quotaLoadFailed.value = true
  } finally {
    if (!quotaDisposed) quotaLoading.value = false
  }
}
const sessionQuotaReached = computed(() => quotaReached('concurrent_sessions'))

const form = reactive({
  daemonId: '',
  agent: 'claude-code',
  cwd: '~/',
  prompt: '',
  permission: defaultPermission('claude-code') as PermissionConfig | undefined,
  effort: '',
  model: '',  // '' = follow host default | opus | sonnet | haiku alias
	 codexHomeId: '',
  // Scheme A/C/D advanced options
  autoCreateDir: false,  // 目录不存在时自动创建（默认关，H-7：需操作者显式选择）
  worktree: false,       // Git worktree 隔离（默认关）
  force: false,          // 明知 cwd 被占用仍强制创建（cwd_in_use 错误后出现）
})
const supportsWorktree = computed(() => !['opencode', 'dsh'].includes(form.agent))
const showDirectory = ref(false)
const showHosts = ref(false)
const selectedHostOnline = computed(() => !!props.daemons?.find(d => d.daemon_id === form.daemonId && d.daemon_online))
function cwdKey(host: string, agent: string) { return `pocketctl_cwd:${host}:${agent}` }
function codexHomeKey(host: string) { return `pocketctl_codex_home:${host}` }
function selectDirectory(path: string) { form.cwd = path; showDirectory.value = false }
let modelRequestId = ''
function requestModels() {
  models.value = []; modelsLoaded.value = false; creationCapabilities.value = null; dshPermissionModes.value = []; dshCreationReason.value = ''; form.effort = ''; form.model = ''
  modelRequestId = createClientId()
  if (form.daemonId && selectedHostOnline.value) send({ type: 'list_models', daemon_id: form.daemonId, agent: form.agent, codex_home_id: form.agent === 'codex' ? form.codexHomeId || undefined : undefined, request_id: modelRequestId })
}
type CodexHomeOption = { id: string; label: string; primary?: boolean }
const codexHomes = ref<CodexHomeOption[]>([])
const codexHomesLoaded = ref(false)
let codexHomeRequestId = ''
function requestCodexHomes() {
  codexHomes.value = []
  codexHomesLoaded.value = false
  form.codexHomeId = ''
  if (!form.daemonId || !selectedHostOnline.value || form.agent !== 'codex') return
  codexHomeRequestId = createClientId()
  send({ type: 'list_codex_homes', daemon_id: form.daemonId, request_id: codexHomeRequestId })
}
function selectCodexHome() {
  if (form.codexHomeId) localStorage.setItem(codexHomeKey(form.daemonId), form.codexHomeId)
  requestModels()
}
const showAdvanced = ref(false)  // 高级选项折叠状态
const menuHost = ref<HTMLElement>()
const failurePanel = ref<HTMLElement>()
const failure = ref<{ kind: string; params: Record<string, string>; detail: string }>()
const cwdInUse = computed(() => failure.value?.kind === 'cwd_in_use')
// Available models for the selected host (populated by list_models → model_list)
const models = ref<Array<{ alias: string; name: string; is_default?: boolean; supported_reasoning_efforts?: string[]; default_reasoning_effort?: string }>>([])
type CreationCapabilities={version:number;supported:boolean;managed_runtime:boolean;default_model?:string;permission_presets:string[];approval_policies:string[];sandbox_modes:string[];reason?:string}
const creationCapabilities=ref<CreationCapabilities|null>(null)
const dshPermissionModes = ref<string[]>([])
const dshCreationReason = ref('')
const dshCreationHint = computed(() => {
  if (!modelsLoaded.value) return 'new_session.model_loading'
  if (dshCreationReason.value === 'dsh_not_configured') return 'new_session.dsh_not_configured'
  if (dshCreationReason.value) return 'new_session.dsh_host_unavailable'
  if (!models.value.length) return 'session.dsh.noModels'
  return ''
})
const effortOptions = computed(() => ['codex','dsh'].includes(form.agent) ? models.value.find(model => model.alias === (form.model || creationCapabilities.value?.default_model || models.value.find(m => m.is_default)?.alias))?.supported_reasoning_efforts || [] : [])
function updateDSHCreation(value: {model:string;effort:string;permission:string}) {
 form.model = value.model
 form.effort = value.effort
 form.permission = value.permission ? {agent:'dsh',preset:value.permission} : undefined
}
function effortLabel(effort: string) { const key = `session.effort.${effort}`; const value = t(key); return value === key ? effort : value }
watch([() => form.model, () => form.agent, () => form.codexHomeId], () => { form.effort = '' }, {flush:'sync'})
const modelsLoaded = ref(false)  // true once model_list response received (even if empty)
const creating = ref(false)
const charCount = ref(0)
const selectedDaemonName = computed(() => {
  const d = props.daemons?.find((x: any) => x.daemon_id === form.daemonId)
  return d?.daemon_alias || d?.hostname || form.daemonId || t('nav.hosts')
})

const CREATE_CAPABLE_AGENTS = new Set<AgentType>(['claude-code', 'codex', 'opencode', 'zcode-managed', 'dsh'])
function isCreateCapableAgent(agent: string): agent is AgentType {
  return CREATE_CAPABLE_AGENTS.has(agent as AgentType)
}

const canStart = computed(() => (!cwdInUse.value || form.force)
  && selectedHostOnline.value && isCreateCapableAgent(form.agent)
  && (form.agent !== 'dsh' || (modelsLoaded.value && !dshCreationHint.value))
  && (form.agent !== 'codex' || (codexHomesLoaded.value && !!form.codexHomeId && creationCapabilities.value?.supported!==false && !codexConfigUnavailable.value)))
const creationPermissionOptions = computed(() => permissionOptions(form.agent as AgentType, true).map(option=>({...option,disabled:form.agent==='codex' && !!creationCapabilities.value && !creationCapabilities.value.permission_presets.includes(option.value)})))
const codexConfigUnavailable=computed(()=>{
  const cap=creationCapabilities.value,config=codexPermission.value
  return !!cap && !!config && (!cap.permission_presets.includes(config.preset) || (!!config.approval_policy && !cap.approval_policies.includes(config.approval_policy)) || (!!config.sandbox_mode && !cap.sandbox_modes.includes(config.sandbox_mode)))
})
const codexPermission = computed(() => form.permission?.agent === 'codex' ? form.permission : undefined)
const permissionValue = computed({
  get: () => form.permission?.agent === 'claude-code' ? form.permission.mode : form.permission?.preset || '',
  set: (value: string) => {
    form.permission = form.agent === 'claude-code'
      ? { agent: 'claude-code', mode: value as ClaudeMode }
      : value==='custom' ? {agent:'codex',preset:'custom',approval_policy: (creationCapabilities.value?.approval_policies[0] || 'on-request') as 'on-request'|'untrusted'|'never',sandbox_mode:'workspace-write'} : expandCodexPreset(value as CodexPreset)
  },
})
function selectHost(d: any) {
  if (creating.value || !d.daemon_online) return
  form.daemonId = d.daemon_id
  showHosts.value = false
}

// selectAgent switches agent and re-queries that agent's available models for the
// selected host. OpenCode models come from its serve API.
function selectAgent(agent: string) {
  if (creating.value || !isCreateCapableAgent(agent)) return
  if (form.agent === agent) return
  form.agent = agent
  form.permission = defaultPermission(agent)
  models.value = []
  modelsLoaded.value = false
  form.model = ''
  if (agent === 'opencode' || agent === 'dsh') form.worktree = false
  form.cwd = localStorage.getItem(cwdKey(form.daemonId, agent)) || '~/'
  if (agent === 'codex') requestCodexHomes()
  else requestModels()
}

function updateCharCount() {
  charCount.value = form.prompt.length
}

function hideError() {
  failure.value = undefined
  form.force = false
}

// A recovered request only has an ID and a host/project scope. Never offer to
// override a directory conflict using a different draft's working directory.
let submittedRequestId = ''
const failureKinds = new Map([
  ['no_cli', 'no_cli'],
  ['bad_cwd', 'bad_cwd'],
  ['cwd_in_use', 'cwd_in_use'],
  ['cwd_not_authorized', 'cwd_not_authorized'],
  ['start_fail', 'start'],
  ['daemon_offline', 'offline'],
  ['connection_unavailable', 'connection'],
  ['concurrent_session_quota_exceeded', 'quota'],
  ['unsupported_effort', 'effort'],
  ['remote_permission_denied', 'permission'],
  ['invalid_permission', 'permission'],
  ['codex_managed_required', 'managed'],
  ['codex_project_skills_invalid', 'skills'],
  ['unsupported_agent', 'agent'],
  ['observer_read_only', 'read_only'],
  ['demo_read_only', 'read_only'],
  ['invalid_project', 'project'],
  ['quota_grant_invalid', 'grant'],
  ['quota_reservation_binding_conflict', 'binding'],
  ['session_unavailable', 'unavailable'],
])
watch(sessionQuotaReached,full=>{ if(!full && failure.value?.kind==='quota') hideError() })
function showError(reason: string, err?: string, recovered = false) {
  let kind = failureKinds.get(reason) ?? 'unknown'
  if (recovered && kind === 'cwd_in_use') kind = 'previous_cwd'
  if (kind === 'bad_cwd' && form.worktree && !recovered) kind = 'worktree'
  const params = {
    agent: recovered ? t('new_session.agent_label') : agentDisplayName(form.agent),
    cwd: form.cwd || '~/',
  }
  const detail = typeof err === 'string' ? err.trim() : ''
  failure.value = { kind, params, detail: detail || (kind === 'unknown' ? reason : '') }
  form.force = false
  nextTick(() => {
    const panel = failurePanel.value
    if (!panel) return
    if (panel.parentElement) panel.parentElement.scrollTop = 0
    panel.focus({ preventScroll: true })
  })
}

let cleanupFns: (() => void)[] = []
let timeoutTimer: ReturnType<typeof setTimeout> | null = null
let pendingSessionId = ''
const currentRequestId = ref('')
const project = computed(() => selectedProjectId.value || '')
const checking = ref(false)
function storagePrefix() {
  const endpoint = new URL(getRelayWs(), location.href)
  return 'pocketctl-create:' + JSON.stringify([endpoint.origin + endpoint.pathname, user.value?.id]) + ':'
}
function scopeKey() {
  return user.value?.id && form.daemonId ? storagePrefix() + JSON.stringify([form.daemonId, project.value]) : ''
}
type RecoveryChoice = { key: string; host: string; hostName: string; project: string }
const recoveryChoices = ref<RecoveryChoice[]>([])
function findRecoveries() {
  const prefix = storagePrefix()
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
  recoveryChoices.value = keys.flatMap(key => {
    if (!user.value?.id || !key?.startsWith(prefix)) return []
    try {
      const [host, projectId] = JSON.parse(key.slice(prefix.length))
      const daemon = props.daemons?.find(d => d.daemon_id === host)
      if (!daemon || (props.preSelectedDaemonId && props.preSelectedDaemonId !== host)
        || (props.projectId && props.projectId !== projectId)) return []
      return [{ key, host, hostName: daemon.daemon_alias || daemon.hostname || host, project: projectId }]
    } catch { return [] }
  })
}
function selectRecovery(choice: RecoveryChoice) {
  form.daemonId = choice.host
  selectedProjectId.value = choice.project
  restoreRequest()
}
let requestScope = ''
function stopWaiting() {
  if (timeoutTimer) clearTimeout(timeoutTimer)
  timeoutTimer = null
  creating.value = false
}
function waitForResult() {
  stopWaiting()
  creating.value = true
  timeoutTimer = setTimeout(stopWaiting, 15000)
}
function forgetRequest() {
  if (requestScope && localStorage.getItem(requestScope) === currentRequestId.value) localStorage.removeItem(requestScope)
  stopWaiting()
  submittedRequestId = ''
  currentRequestId.value = requestScope = pendingSessionId = ''
  findRecoveries()
}
function checkResult() {
  if (!currentRequestId.value || requestScope !== scopeKey()) return
  checking.value = true
  waitForResult()
  if (send({ type: 'session_create_status', request_id: currentRequestId.value, daemon_id: form.daemonId, project_id: project.value || undefined }) === false) stopWaiting()
}
function restoreRequest() {
  stopWaiting()
  pendingSessionId = ''
  requestScope = scopeKey()
  currentRequestId.value = requestScope ? localStorage.getItem(requestScope) || '' : ''
  if (currentRequestId.value) checkResult()
}
function matchesRequest(msg: any) {
  return !!currentRequestId.value && requestScope === scopeKey() && msg.request_id === currentRequestId.value
    && (!msg.daemon_id || msg.daemon_id === form.daemonId)
}
function completeRequest(sid: string) {
  if (!sid) return
  if (sid.startsWith('pending')) { pendingSessionId = sid; return }
  forgetRequest()
  router.push({ path: `/session/${sid}`, query: { host: form.daemonId } })
  emit('close')
}
function startSession() {
  if (!canStart.value || creating.value || !isCreateCapableAgent(form.agent) || !scopeKey()) return
  if (currentRequestId.value || localStorage.getItem(scopeKey())) { restoreRequest(); return }
  if (sessionQuotaReached.value) { showError('concurrent_session_quota_exceeded'); return }
  requestScope = scopeKey()
  checking.value = false
  submittedRequestId = createClientId()
  currentRequestId.value = submittedRequestId
  localStorage.setItem(requestScope, currentRequestId.value)
  const force = cwdInUse.value && form.force
  hideError()
  if (form.cwd) localStorage.setItem(cwdKey(form.daemonId, form.agent), form.cwd)
  waitForResult()
  const sent = send({
    type: 'session_create',
    request_id: currentRequestId.value,
    daemon_id: form.daemonId,
    project_id: project.value || undefined,
    agent: form.agent,
    cwd: form.cwd || undefined,
    prompt: form.prompt || undefined,
    permission: form.permission,
    model: form.model || (form.agent === 'dsh' && form.effort ? models.value.find(m => m.is_default)?.alias : undefined),
    effort: ['codex','dsh'].includes(form.agent) && effortOptions.value.includes(form.effort) ? form.effort : undefined,
    codex_home_id: form.agent === 'codex' ? form.codexHomeId : undefined,
    worktree: supportsWorktree.value && form.worktree || undefined,
    auto_create_dir: form.autoCreateDir || undefined,
    force: force || undefined,
  })

  if (sent === false) {
    forgetRequest()
    showError('connection_unavailable')
  }
}

// Auto-select daemon: ① 若传入 preSelectedDaemonId（从某主机跳来带 host filter）则预选它；
// ② 否则当可选（在线）主机恰好一台时，自动选中它，省去手动点击。
// 用户手动切换/取消后（form.daemonId 非空），不再自动覆盖。
// immediate: 必须立即执行一次——弹窗打开时 props.daemons 往往已就绪，惰性 watch 不会触发。
let autoSelectDone = false
watch([() => props.daemons, () => props.preSelectedDaemonId], ([daemons, preId]) => {
  if (autoSelectDone || !daemons?.length) return
  if (form.daemonId) { autoSelectDone = true; return }  // 用户已选择则锁定
  const online = daemons.filter(d => d.daemon_online)
  if (preId) {
    const target = online.find(d => d.daemon_id === preId)
    if (target) { form.daemonId = preId; autoSelectDone = true }
    return
  }
  // 仅一台在线主机 → 自动选中
  if (online.length === 1) { form.daemonId = online[0].daemon_id; autoSelectDone = true }
}, { immediate: true })

// Consent only applies to the rejected destination. Reset before any new receipt arrives.
watch(() => [user.value?.id, form.daemonId, form.agent, form.cwd, form.worktree, form.codexHomeId, project.value],
  hideError, { flush: 'sync' })

// Fetch available models whenever the selected host changes
watch(() => form.daemonId, (id) => {
  showDirectory.value = false
  form.cwd = localStorage.getItem(cwdKey(id, form.agent)) || '~/'
  if (form.agent === 'codex') requestCodexHomes()
  else requestModels()
})

onMounted(() => {
  if (isMobile.value && !props.projects) void listProjects().then(result => { if (!quotaDisposed) availableProjects.value = result.projects }).catch(() => {})
  void refreshQuota()
  connect()
  cleanupFns.push(onEvent('session_created', (msg: any) => {
    if (matchesRequest(msg)) completeRequest(msg.session_id)
  }))
  cleanupFns.push(onEvent('session_id_changed', (msg: any) => {
    const knownPending = !msg.request_id && pendingSessionId && msg.old_session_id === pendingSessionId
      && msg.daemon_id === form.daemonId && requestScope === scopeKey()
    if (matchesRequest(msg) || knownPending) completeRequest(msg.session_id)
  }))
  cleanupFns.push(onEvent('session_create_pending', (msg: any) => { if (matchesRequest(msg)) stopWaiting() }))
  cleanupFns.push(onEvent('session_create_failed', (msg: any) => {
    if (!matchesRequest(msg)) return
    if (msg.dispatched !== false && ['timeout', 'daemon_offline', 'quota_request_already_finalized', 'native_session_create_uncertain', 'duplicate_request'].includes(msg.reason)) { stopWaiting(); return }
    const recovered = currentRequestId.value !== submittedRequestId
    forgetRequest()
    if (msg.reason === 'concurrent_session_quota_exceeded') void refreshQuota()
    showError(msg.reason || '', msg.error, recovered)
  }))
  const recoverOnOpen = () => {
    findRecoveries()
    if (recoveryChoices.value.length === 1) selectRecovery(recoveryChoices.value[0]!)
    else restoreRequest()
  }
  cleanupFns.push(watch([() => user.value?.id, () => props.daemons?.map(d => d.daemon_id).join(',')], () => {
    if (!currentRequestId.value) recoverOnOpen()
    else findRecoveries()
  }))
  cleanupFns.push(watch(scopeKey, (key) => { if (key !== requestScope) restoreRequest() }))
  cleanupFns.push(watch(connected, online => {
    if (currentRequestId.value) { if (online) checkResult(); else stopWaiting() }
  }))
  recoverOnOpen()
  // Receive available models for the selected host (model picker)
  cleanupFns.push(onEvent('model_list', (msg: any) => {
    if (msg.daemon_id !== form.daemonId || msg.agent !== form.agent) return
    if (msg.request_id && msg.request_id !== modelRequestId) return
    if (form.agent==='codex' && msg.codex_home_id && msg.codex_home_id!==form.codexHomeId) return
    creationCapabilities.value = msg.creation_capabilities?.version===1 ? msg.creation_capabilities : null
    dshCreationReason.value = msg.reason || ''
    dshPermissionModes.value = msg.permission_mutable_modes || []
    if (form.permission?.agent === 'dsh' && !dshPermissionModes.value.includes(form.permission.preset)) form.permission = undefined
    models.value = msg.models || []
    modelsLoaded.value = true
  }))
  cleanupFns.push(onEvent('codex_home_list', (msg: any) => {
    if (msg.daemon_id !== form.daemonId) return
    if (msg.request_id && msg.request_id !== codexHomeRequestId) return
    codexHomes.value = Array.isArray(msg.codex_homes) ? msg.codex_homes : []
    const remembered = localStorage.getItem(codexHomeKey(form.daemonId))
    form.codexHomeId = codexHomes.value.find(home => home.id === remembered)?.id
      || codexHomes.value.find(home => home.primary)?.id
      || codexHomes.value[0]?.id
      || ''
    codexHomesLoaded.value = true
    requestModels()
  }))
  form.cwd = localStorage.getItem(cwdKey(form.daemonId, form.agent)) || '~/'
  if (form.agent === 'codex') requestCodexHomes()
  else requestModels()
  // Close on Escape
  const escHandler = (e: KeyboardEvent) => { if (e.key === 'Escape' && !showDirectory.value) emit('close') }
  document.addEventListener('keydown', escHandler)
  cleanupFns.push(() => document.removeEventListener('keydown', escHandler))
})

onUnmounted(() => {
  quotaDisposed = true
  for (const fn of cleanupFns) fn()
  if (timeoutTimer) clearTimeout(timeoutTimer)
})
</script>

<style scoped>
/* Overlay */
.modal-overlay {
  position: fixed; inset: 0;
  background: rgba(1, 4, 9, 0.6);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  z-index: 100;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  animation: fade-in 0.2s ease;
}
[data-theme="light"] .modal-overlay { background: rgba(31, 35, 40, 0.3); }
@keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }

/* Dialog */
.modal-dialog {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-2xl, 16px);
  width: 100%; max-width: 560px; max-height: 90dvh;
  overflow: hidden; display: flex; flex-direction: column;
  animation: slide-up 0.25s ease;
  box-shadow: var(--shadow-lg);
  transition: background var(--transition), border-color var(--transition);
}
@keyframes slide-up { from { opacity: 0; transform: translateY(24px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }

/* Header */
.modal-header { display: flex; align-items: center; justify-content: space-between; padding: 16px 20px 0; }
.modal-title { font-family: var(--font-display); font-size: 18px; font-weight: 700; color: var(--fg); }
.modal-close {
  width: 28px; height: 28px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--surface-hover);
  display: flex; align-items: center; justify-content: center;
  cursor: pointer; color: var(--fg-secondary);
  transition: background 0.15s, color 0.15s;
}
.modal-close:hover { background: var(--surface-active); color: var(--fg); }

/* Body */
.modal-body { padding: 14px 20px 18px; overflow-y: auto; }

/* Labels */
.field-label {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; font-weight: 600; color: var(--fg-secondary);
  margin-bottom: 7px; text-transform: uppercase; letter-spacing: 0.4px;
}
.field-label svg { color: var(--fg-tertiary); }

/* Host Selector */
.host-selector { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
.host-option {
  display: flex; align-items: center; gap: 12px; padding: 9px 14px;
  border: 2px solid var(--border); border-radius: var(--radius-lg);
  cursor: pointer; transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
  background: var(--bg);
}
.host-option:hover { border-color: var(--border-light); background: var(--surface-hover); }
.host-option.selected { border-color: var(--accent); background: var(--accent-subtle, rgba(88,166,255,0.06)); box-shadow: 0 0 0 1px var(--accent-muted); }
.host-option.disabled { opacity: 0.45; cursor: not-allowed; pointer-events: none; }
.host-radio {
  width: 20px; height: 20px; border-radius: 50%; border: 2px solid var(--border);
  display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  transition: border-color 0.15s, background 0.15s;
}
.host-option.selected .host-radio { border-color: var(--accent); background: var(--accent); }
.host-option.selected .host-radio::after { content: ''; width: 6px; height: 6px; border-radius: 50%; background: #fff; }
.host-icon {
  width: 36px; height: 36px; border-radius: var(--radius-md);
  background: var(--surface-active); display: flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.host-icon svg { width: 18px; height: 18px; color: var(--fg-secondary); }
.host-info { flex: 1; min-width: 0; }
.host-name { font-size: 14px; font-weight: 600; color: var(--fg); display: flex; align-items: center; gap: 6px; }
.host-alias-tag { font-size: 10px; font-weight: 500; color: var(--accent); background: var(--accent-muted); padding: 1px 6px; border-radius: 4px; }
.host-meta { font-size: 11px; color: var(--fg-tertiary); font-family: var(--font-mono); margin-top: 2px; }
.host-status { flex-shrink: 0; }
.host-empty { text-align: center; padding: 16px; font-size: 13px; color: var(--fg-tertiary); }

/* Agent Pills */
.agent-pills { display: flex; gap: 6px; margin-bottom: 16px; }
.model-select {
  width: 100%; padding: 9px 12px; margin-bottom: 16px;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg); color: var(--fg); font-size: 13px;
  cursor: pointer; transition: border-color 0.15s ease;
}
.model-select:hover { border-color: var(--border-light); }
.model-select:focus { outline: none; border-color: var(--accent); }
.agent-pill {
  flex: 1; padding: 9px 14px; border-radius: var(--radius-md);
  font-size: 13px; font-weight: 600; border: 2px solid var(--border);
  cursor: pointer; transition: all 0.15s; font-family: var(--font-body);
  text-align: center; background: var(--bg); color: var(--fg-secondary);
  display: flex; align-items: center; justify-content: center; gap: 6px;
}
.agent-pill:hover { border-color: var(--border-light); color: var(--fg); }
.agent-pill svg{width:14px;height:14px;flex:none}.agent-pill{display:inline-flex;align-items:center;justify-content:center;gap:5px}
.agent-pill.selected { border-color: var(--accent); background: var(--accent-subtle, rgba(88,166,255,0.06)); color: var(--accent); }
.coming-badge { font-size: 10px; font-weight: 500; color: var(--warning, #d29922); background: rgba(210,153,34,0.15); padding: 1px 6px; border-radius: 4px; }

/* Codex Notice */
.codex-notice { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--fg-secondary); padding: 10px 14px; background: var(--bg); border-radius: var(--radius-md); margin-bottom: 20px; border: 1px solid var(--border); }
.codex-notice svg { color: var(--warning, #d29922); flex-shrink: 0; }

/* Form */
.form-group { margin-bottom: 14px; }
.dir-input {
  display: flex; align-items: center; background: var(--bg);
  border: 1px solid var(--border); border-radius: var(--radius-md);
  padding: 0 12px; gap: 10px; transition: border-color 0.15s, box-shadow 0.15s;
}
.dir-input:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-muted); }
.dir-input svg { flex-shrink: 0; color: var(--fg-tertiary); }
.dir-input input {
  flex: 1; min-width: 0; background: none; border: none; color: var(--fg);
  font-family: var(--font-mono); font-size: 13px; padding: 9px 0; outline: none;
}
.dir-input input::placeholder { color: var(--fg-tertiary); }

.prompt-area {
  width: 100%; min-height: 80px; background: var(--bg);
  border: 1px solid var(--border); border-radius: var(--radius-md);
  padding: 10px 12px; color: var(--fg); font-family: var(--font-body);
  font-size: 13px; outline: none; resize: vertical; line-height: 1.6;
  transition: border-color 0.15s, box-shadow 0.15s; box-sizing: border-box;
}
.prompt-area:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-muted); }
.prompt-area::placeholder { color: var(--fg-tertiary); }
.char-count { text-align: right; font-size: 11px; color: var(--fg-tertiary); margin-top: 4px; }
.permission-custom-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
.quota-banner { display: flex; flex-wrap: wrap; flex-shrink: 0; align-items: center; gap: 8px; padding: 9px 12px; margin: 14px 20px 0; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg); color: var(--fg-secondary); font-size: 12px; }
.quota-retry{border:0;background:none;color:var(--accent);cursor:pointer;padding:0;font:inherit}
.quota-banner strong { color: var(--fg); font-family: var(--font-mono); }
.quota-banner.reached { border-color: var(--warning); background: var(--warning-bg); }
.quota-banner.over { border-color: var(--error); background: var(--error-bg); }

/* Advanced Options (Scheme A/C/D) */
.advanced-section { margin-bottom: 16px; }
.advanced-toggle {
  display: flex; align-items: center; gap: 4px;
  background: none; border: none; cursor: pointer;
  font-size: 12px; font-weight: 600; color: var(--fg-secondary);
  text-transform: uppercase; letter-spacing: 0.4px;
  padding: 0; font-family: var(--font-body);
}
.advanced-toggle:hover { color: var(--fg); }
.advanced-toggle svg { color: var(--fg-tertiary); flex-shrink: 0; }
.advanced-body {
  margin-top: 8px; padding: 10px 12px;
  background: var(--bg); border: 1px solid var(--border);
  border-radius: var(--radius-md);
  display: flex; flex-direction: column; gap: 10px;
}
.advanced-option { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
.advanced-option input[type="checkbox"]:disabled { opacity: 0.4; cursor: not-allowed; }
.advanced-option:has(input[type="checkbox"]:disabled) { opacity: 0.6; cursor: not-allowed; }
.advanced-option input[type="checkbox"] {
  margin-top: 2px; width: 16px; height: 16px; accent-color: var(--accent);
  cursor: pointer; flex-shrink: 0;
}
.option-text { display: flex; flex-direction: column; gap: 2px; }
.option-label { font-size: 13px; font-weight: 500; color: var(--fg); }
.option-hint { font-size: 11px; color: var(--fg-tertiary); line-height: 1.4; }
.creation-menu-host { display: contents; }
.cwd-in-use-confirm { margin-top: 10px; }
.cwd-in-use-confirm .option-hint { color: var(--fg-secondary); }

/* Error Banner (设计稿 .modal-error) */
.modal-error { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: var(--radius-md); background: rgba(248,81,73,0.1); border: 1px solid rgba(248,81,73,0.35); margin-bottom: 12px; animation: fade-in 0.2s ease; }
[data-theme="light"] .modal-error { background: var(--error-bg); border-color: rgba(207,34,46,0.3); }
.modal-error .err-icon { color: var(--error); margin-top: 1px; flex-shrink: 0; }
.modal-error .err-body { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 13px; line-height: 1.5; }
.modal-error .err-title { font-size: 13px; font-weight: 600; color: var(--error); }
.modal-error .err-desc { margin-top: 4px; color: var(--fg); }
.modal-error .err-advice { margin-top: 4px; color: var(--fg-secondary); }
.modal-error .err-detail { margin-top: 8px; color: var(--fg-secondary); font-size: 12px; }
.modal-error .err-detail summary { cursor: pointer; color: var(--accent); }
.modal-error .err-detail div { margin-top: 4px; white-space: pre-wrap; }
.modal-error:focus { outline: none; }
.modal-error .err-close { background: none; border: none; color: var(--fg-tertiary); cursor: pointer; padding: 2px; flex-shrink: 0; }
.modal-error .err-close:hover { color: var(--fg); }
@keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }

/* Footer */
.modal-footer { display: flex; gap: 10px; padding-top: 4px; }
.btn { padding: 10px; font-size: 14px; font-weight: 600; border-radius: var(--radius-md); cursor: pointer; border: none; font-family: var(--font-body); transition: background 0.15s; }
.btn-cancel { flex: 1; background: var(--surface-hover); color: var(--fg-secondary); border: 1px solid var(--border); }
.btn-cancel:hover:not(:disabled) { background: var(--surface-active); color: var(--fg); }
.btn-cancel:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-start {
  flex: 2; background: var(--primary-btn); color: #fff;
  display: flex; align-items: center; justify-content: center; gap: 6px;
}
.btn-start:hover:not(:disabled) { background: var(--primary-btn-hover); }
.btn-start:disabled { opacity: 0.4; cursor: not-allowed; }
.btn-content { display: inline-flex; align-items: center; gap: 6px; }

.configuration-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px;grid-template-areas:"model permission" "effort effort" "cwd cwd"}.model-field{grid-area:model;min-width:0}.permission-field{grid-area:permission;min-width:0}.codex-effort-field{grid-area:effort;min-width:0}.cwd-field{grid-area:cwd;min-width:0}
.host-summary { display:flex; justify-content:space-between; gap:12px; width:100%; margin-bottom:16px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg); color:var(--fg); cursor:pointer; text-align:left; }
.host-online {color:var(--success);font-size:12px}.host-unavailable {color:var(--fg-secondary);font-size:12px}
.browse-directory {align-self:stretch;border:0;border-left:1px solid var(--border);padding:0 12px;background:none;color:var(--accent);cursor:pointer;white-space:nowrap}.browse-directory:disabled{opacity:.4;cursor:not-allowed}
.modal-footer{position:sticky;bottom:-18px;background:var(--surface);padding:12px 0;margin-top:4px;z-index:1}
@media(prefers-reduced-motion:reduce){.modal-overlay,.modal-dialog{animation:none!important}}
/* Mobile */
@media (max-width: 768px) {
  .modal-overlay { padding: 0; align-items: flex-end; }
  .modal-dialog { max-width: 100%; border-radius: 16px 16px 0 0; padding-bottom: env(safe-area-inset-bottom); animation: slide-up-mobile 0.3s ease; }
  @keyframes slide-up-mobile { from { transform: translateY(100%); } to { transform: translateY(0); } }
  .modal-footer { flex-direction: row; }
  .configuration-grid{display:flex;flex-direction:column}
  .browse-directory{min-width:44px;min-height:44px;padding:0 8px}.browse-directory span{display:none}
  .dir-input input,.model-select,.prompt-area{font-size:16px}
  .agent-pill{border-radius:999px;padding:9px 6px}.agent-pill.selected{background:var(--accent);color:var(--bg)}
}


.mobile-sheet-handle,.mobile-close-label,.mobile-create-project,.mobile-quota { display: none; }
.creation-host { min-width: 0; }
.modal-body .quota-banner { margin: 0 0 16px; }
@media (max-width: 768px) {
  .desktop-quota { display: none; }.mobile-quota { display: flex; }
  .modal-overlay.new-session-overlay { padding: max(12px, env(safe-area-inset-top)) 0 0; background: #0007; backdrop-filter: none; }
  .new-session-overlay .modal-dialog { max-height: calc(100dvh - max(16px, env(safe-area-inset-top))); border-radius: 24px 24px 0 0; border-bottom: 0; padding-bottom: 0; }
  .mobile-sheet-handle { display: block; width: 32px; height: 4px; flex: 0 0 4px; margin: 12px auto 4px; border-radius: 3px; background: var(--border-light); }
  .modal-header { flex-shrink: 0; padding: 8px 24px 12px; }
  .modal-title { font: 600 21px/1.4 var(--font-body); letter-spacing: -.5px; }
  .modal-close { width: auto; min-width: 44px; height: 44px; border: 0; background: none; border-radius: 8px; color: var(--fg-secondary); font-size: 13px; }
  .modal-close svg { display: none; }
  .mobile-close-label { display: inline; }
  .modal-body { padding: 12px 24px max(16px, env(safe-area-inset-bottom)); overscroll-behavior: contain; scroll-padding-bottom: 90px; }
  .creation-destination { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
  .mobile-create-project { display: block; min-width: 0; }
  .creation-destination .field-label { min-height: 18px; font-size: 11px; margin-bottom: 8px; }
  .host-summary { min-height: 44px; margin-bottom: 18px; padding: 10px 12px; align-items: center; gap: 6px; font-size: 12px; border-radius: 10px; }
  .host-summary > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .host-summary > span:last-child { flex-shrink: 0; font-size: 10px; }
  .field-label { text-transform: none; letter-spacing: 0; font-size: 12px; font-weight: 400; margin-bottom: 9px; color: var(--fg-secondary); }
  .field-label > svg { display: none; }
  .modal-body > .field-label { display: none; }
  .modal-body .quota-banner { padding: 9px 12px; margin-bottom: 20px; font-size: 11px; border: 0; border-radius: 10px; }
  .agent-pills { display: flex; flex-wrap: nowrap; gap: 8px; overflow-x: auto; scrollbar-width: none; margin-bottom: 22px; padding: 1px 0; }
  .agent-pill { flex: 0 0 auto; min-height: 40px; padding: 8px 14px; border-radius: 12px; font-size: 13px; border-color: transparent; }
  .agent-pill.selected { color: var(--bg); background: var(--accent); border-color: var(--accent); box-shadow: none; }
  .agent-pill svg { width: 13px; height: 13px; }
  .configuration-grid { display: flex; gap: 0; }
  .model-field { order: 0; }.codex-effort-field { order: 1; }.cwd-field { order: 2; }.permission-field { order: 3; }
  .form-group,.model-field,.permission-field { margin-bottom: 20px; }
  .model-field :deep(.action-select-trigger),.permission-field :deep(.action-select-trigger),.mobile-create-project :deep(.action-select-trigger),.codex-effort-field :deep(.action-select-trigger) { min-height: 44px; background: var(--bg); border-radius: 10px; padding: 10px 12px; font-size: 13px; }
  .dir-input { min-height: 44px; padding: 0 0 0 12px; border-radius: 10px; }
  .dir-input > svg { display: none; }
  .dir-input input { min-width: 0; font-size: 16px; }
  .browse-directory { border-left: 0; min-width: 44px; }
  .prompt-area { min-height: 88px; border-radius: 10px; }
  .permission-custom-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .permission-custom-grid :deep(.action-select-trigger) { font-size: 12px; }
  .field-hint { line-height: 1.6; font-size: 11px; }
  .modal-footer { bottom: calc(-1 * max(16px, env(safe-area-inset-bottom))); padding: 12px 0 max(12px, env(safe-area-inset-bottom)); margin-top: 12px; border-top: 1px solid var(--border); }
  .modal-footer .btn-cancel { display: none; }
  .modal-footer .btn-start { flex: 1; min-height: 48px; border-radius: 12px; }
}

@media (max-width: 768px) {
  .new-session-overlay .host-summary,
  .new-session-overlay .quota-banner,
  .new-session-overlay .agent-pill:not(.selected),
  .new-session-overlay .dir-input,
  .new-session-overlay .prompt-area,
  .new-session-overlay :deep(.action-select-trigger) {
    background: var(--surface); color: var(--fg); border: 1px solid var(--border);
  }
}
</style>
