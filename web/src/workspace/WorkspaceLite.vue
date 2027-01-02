<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { Binding, WorkspaceClient, Snapshot, Skill, Receipt, Selection, Call } from './model'

const props = defineProps<{ client: WorkspaceClient, lang: 'zh' | 'en' }>()
const t = (zh: string, en: string) => props.lang === 'zh' ? zh : en
const labels: Record<string, [string,string]> = {
  not_executed:['已确认未执行','Confirmed not executed'],conflict:['证据冲突，保留阻断','Conflicting evidence, still blocked'],
  missing:['目录或仓库缺失','Directory or repository missing'], denied:['权限不足或目录受限','Access restricted'],
  unknown:['未知','Unknown'], identity_mismatch:['仓库身份不符','Origin mismatch'],
  branch_mismatch:['分支异常','Unexpected branch'], clean:['干净','Clean'],dirty:['有未提交修改','Local changes'],
  ready:['分支与版本已读取','Version read'], requested:['已发送，待接收','Requested'],
  received:['Agent 已接收','Received by Agent'], started:['工具执行中','Tool started'],
  returned:['工具已返回，待平台核对','Tool returned, awaiting platform'],
  platform:['平台已回读','Platform result retrieved'], result_unknown:['结果未知，请按原请求核对','Unknown, check original request'],
  stale:['版本已变化，结果失效','Stale result'], passed:['通过','Passed'], failed:['失败','Failed'],
  query:['只读查询','Read only'],test:['测试环境操作','Test environment action'],
  host_query:['主机回查，未经可信连接器验证','Host query, no connector verification'],
  tool_event:['工具事件','Tool event'],agent_event:['Agent 回执','Agent receipt'],request:['调用请求','Request']
}
const label = (key: string) => labels[key] ? t(...labels[key]) : key
const list = ref<Binding[]>([])
const chosen = ref('')
const snapshot = ref<Snapshot>()
const skills = ref<Skill[]>([])
const entry = ref('')
const repo = ref('')
const busy = ref(false)
const error = ref('')
const changed = ref<string[]>([])
const preview = ref<{call: Call, fingerprint: string, selection: Selection}>()
const receipt = ref<Receipt>()
const requests = ref<Record<string,string[]>>({})
const ready = computed(() => snapshot.value?.versions.every(v => v.state === 'ready'))
async function perform(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch {
    list.value = []
    preview.value = undefined
    snapshot.value = undefined
    receipt.value = undefined
    error.value = t('无法核对权限或结果。请重新检查版本，已发送的请求请按原编号回读。','Unable to verify access or outcome. Refresh and check the original request.')
  } finally { busy.value = false }
}
function load() {
  return perform(async () => {
    list.value = await props.client.list()
    if (!list.value.some(x => x.workspace_id === chosen.value)) chosen.value = list.value[0]?.workspace_id || ''
    if (chosen.value) await inspect()
    else { snapshot.value = undefined; preview.value = undefined; receipt.value = undefined }
  })
}
async function inspect() {
  const previous = snapshot.value
  preview.value = receipt.value = undefined
  skills.value = []
  entry.value = ''
  const next = await props.client.check(chosen.value)
  changed.value = next.versions.filter(v => previous?.workspace_id === next.workspace_id
    && previous.versions.some(old => old.repository_id === v.repository_id && old.commit_sha && old.commit_sha !== v.commit_sha)).map(v => v.repository_id)
  snapshot.value = next
  if (previous?.workspace_id !== next.workspace_id || !next.versions.some(v => v.repository_id === repo.value)) {
    repo.value = next.versions[0]?.repository_id || ''
  }
  try { requests.value[next.workspace_id] = await props.client.history(next.workspace_id) }
  catch { requests.value[next.workspace_id] = []; error.value = t('暂时无法读取历史记录','History unavailable') }
  try { skills.value = (await props.client.skills(next.workspace_id)).filter(s => s.mode === 'query') } catch { skills.value = [] }
}
function prepare() {
  return perform(async () => {
    receipt.value = undefined
    const selection = {workspace_id:chosen.value, snapshot_id:snapshot.value!.snapshot_id,
      repository_id:repo.value, invocation_id:entry.value, request_id:crypto.randomUUID()}
    preview.value = { ...await props.client.preview(selection), selection }
  })
}
function confirmCall() {
  return perform(async () => {
    const { selection, fingerprint } = preview.value!
    preview.value = undefined
    ;(requests.value[chosen.value] ??= []).unshift(selection.request_id)
    receipt.value = await props.client.confirm(selection, fingerprint)
  })
}
function read(request: string) {
  return perform(async () => {
    await inspect()
    receipt.value = await props.client.read(chosen.value, request)
  })
}
onMounted(load)
</script>

<template>
  <section class="workspace" :aria-busy="busy">
    <header><div><small>PocketCtl / Workspace</small><h1>{{ t('需求工作区','Requirement workspace') }}</h1></div>
      <button :disabled="busy" @click="load">{{ t('重新检查','Refresh') }}</button>
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="busy" role="status">{{ t('正在核对…','Checking…') }}</p>
    <p v-if="!list.length && !busy && !error">{{ t('暂无已授权工作区','No authorized workspaces') }}</p>
    <fieldset v-if="list.length" :disabled="busy">
      <label>{{ t('已确认需求 · 主机 · 主会话','Confirmed requirement · Host · Main session') }}
        <select v-model="chosen" @change="perform(inspect)">
          <option v-for="b in list" :key="b.workspace_id" :value="b.workspace_id">{{ b.requirement_ref }} {{ b.title }} · {{ b.daemon_id }} / {{ b.session_id }}</option>
        </select>
      </label>
      <template v-if="snapshot">
        <article>
          <header><strong>{{ snapshot.requirement_ref }} · {{ snapshot.title }}</strong>
            <button @click="perform(() => client.openSession(snapshot!))">{{ t('进入主会话','Open main session') }} ↗</button>
          </header>
          <p>{{ snapshot.daemon_id }} / {{ snapshot.session_id }} · {{ snapshot.environment }}</p>
          <code>{{ snapshot.cwd }}</code>
        </article>
        <header><h2>{{ t('仓库版本','Repository versions') }}</h2><small>{{ t('本机 Git','Host Git') }} · {{ new Date(snapshot.checked_at).toLocaleTimeString() }}</small></header>
        <div class="repos">
          <article v-for="v in snapshot.versions" :key="v.repository_id">
            <header><strong>{{ v.repository_id }}</strong><b :class="{warn:v.state !== 'ready'}">{{ label(v.state) }}</b></header>
            <p>{{ v.origin }}</p><code>{{ v.directory }}</code>
            <p>{{ v.branch || '—' }} · {{ label(v.worktree) }}</p>
            <small v-if="v.checked_at">{{ new Date(v.checked_at).toLocaleString() }} · {{ v.source }}</small><p>{{ t('预期分支','Expected branch') }} {{ v.expected_branch }}</p>
            <b v-if="changed.includes(v.repository_id)" class="warn">{{ t('提交已变化','Commit changed') }}</b>
            <p v-if="v.worktree==='dirty'" class="warn">{{ t('提交检查不包含未提交修改','Commit checks exclude local changes') }}</p>
            <code>{{ v.commit_sha || label('unknown') }}</code>
          </article>
        </div>
        <h2>{{ t('调用技能','Invoke skill') }}</h2>
        <p v-if="!ready">{{ t('请先处理仓库异常','Resolve repository issues first') }}</p>
        <p v-else-if="!skills.length">{{ t('没有可用的已授权技能','No authorized skills available') }}</p>
        <article v-else>
          <div class="repos">
            <label>{{ t('目标仓库','Target repository') }}
              <select v-model="repo" @change="preview=undefined"><option v-for="v in snapshot.versions" :key="v.repository_id">{{ v.repository_id }}</option></select>
            </label>
            <label>{{ t('技能','Skill') }}
              <select v-model="entry" @change="preview=undefined"><option value="" disabled>{{ t('选择技能','Choose skill') }}</option>
                <option v-for="s in skills" :key="s.invocation_id" :value="s.invocation_id">{{ s.name }} · {{ label(s.mode) }}</option>
              </select>
            </label>
          </div>
          <button v-if="!preview" :disabled="!entry" @click="prepare">{{ t('预览调用','Preview') }}</button>
          <template v-else>
            <p>{{ preview.call.requirement_ref }} · {{ preview.call.skill.name }} · {{ label(preview.call.skill.mode) }} · {{ preview.call.environment }}</p>
            <code>{{ preview.call.repository_id }} / {{ preview.call.target.branch }} · {{ preview.call.target.commit_sha }}</code>
            <p>{{ preview.call.daemon_id }} / {{ preview.call.session_id }} · {{ preview.call.invocation_id }}</p>
            <p>{{ t('读取范围','Read scope') }} · {{ preview.call.target.directory }} · {{ t('仓库身份、分支、工作区状态与完整提交，不包含未提交代码的验证。','Repository identity, branch, working tree status and full commit. Local changes are not verified.') }}</p>
            <button class="primary" @click="confirmCall">{{ t('确认调用','Confirm request') }}</button>
            <button @click="preview=undefined">{{ t('取消','Cancel') }}</button>
          </template>
        </article>
        <article v-if="requests[chosen]?.length">
          <h2>{{ t('调用记录','Requests') }}</h2>
          <button v-for="id in requests[chosen]" :key="id" @click="read(id)">{{ t('回读','Check') }} · {{ id }}</button>
          <div v-if="receipt" role="status">
            <p>{{ receipt.call.skill.name }} · {{ receipt.call.repository_id }} · {{ receipt.call.request_id }}</p>
            <code>{{ receipt.call.target.branch }} · {{ receipt.call.target.commit_sha }}</code>
            <strong>{{ label(['stale','conflict'].includes(receipt.verification)?receipt.verification:receipt.stage) }}</strong>
            <p>{{ label(receipt.source) }}</p>
            <p>{{ t('结果仅适用于此仓库及提交','Result applies only to this repository and commit') }}</p>
            <p v-if="receipt.settlement">{{ t('测试操作已结算','Test operation settled') }} · {{ new Date(receipt.settlement.at).toLocaleString() }}</p>
            <p v-else-if="receipt.call.skill.mode==='test'" class="warn">{{ t('待核对，禁止重复执行','Pending verification. Do not retry.') }}</p>
            <template v-if="receipt.proof">
              <p v-if="receipt.proof.observed_sha">{{ t('本机 Git 实查','Local Git observation') }} · {{ receipt.proof.observed_sha }} · {{ t('无 Agent 或平台回执','No Agent or platform receipt') }}</p>
              <p v-if="receipt.proof.tool_result">{{ t('工具结果','Tool result') }} · {{ label(receipt.proof.tool_result) }} · {{ receipt.proof.call_id }}</p>
              <p v-if="receipt.proof.platform_result">{{ t('平台结果','Platform result') }} · {{ label(receipt.proof.platform_result) }} · {{ receipt.proof.pipeline_id }} {{ receipt.proof.report_id }}</p>
              <p v-if="receipt.proof.check_id">{{ receipt.proof.check_id }} · {{ receipt.proof.checked_at }}</p>
              <p v-if="receipt.proof.maven_gav">Maven · {{ receipt.proof.maven_gav }}</p>
              <p v-if="receipt.proof.running_version">{{ t('运行版本','Running version') }} · {{ receipt.proof.running_version }}</p>
            </template>
          </div>
        </article>
      </template>
    </fieldset>
  </section>
</template>

<style scoped>
.workspace{max-width:980px;margin:auto;padding:clamp(14px,3vw,32px);font:14px/1.55 system-ui;color:var(--text,#19253a);overflow-wrap:anywhere}
fieldset{border:0;padding:0;margin:0;min-width:0}
header{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
h1,h2,p{margin:6px 0 12px}h1{font-size:24px}h2{font-size:17px}
small,code,label{color:var(--muted,#53647a)}code{display:block;font-size:13px}
article{background:var(--card,#fff);border:1px solid var(--line,#dae1ec);border-radius:14px;padding:16px;margin:12px 0}
.repos{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
button,select{font:inherit;color:inherit;background:var(--card,#fff);border:1px solid var(--line,#d2dbe8);border-radius:9px;padding:8px 12px;min-height:42px;max-width:100%;margin:4px 4px 4px 0;cursor:pointer;overflow-wrap:anywhere}
select{display:block;width:100%}button:disabled{opacity:.5;cursor:default}
.primary{background:var(--brand,#305ac8);color:white}b{color:var(--brand,#305ac8);font-size:13px}
.warn,[role=alert]{color:var(--danger,#ba412d)}
@media(max-width:680px){.repos{grid-template-columns:minmax(0,1fr);gap:0}article{padding:12px}h1{font-size:20px}button{min-height:44px}}
</style>
