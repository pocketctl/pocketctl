<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const checks={
  passed:['平台检查通过','Platform check passed'],failed:['平台检查失败','Platform check failed'],
  stale:['检查已过期','Outdated check'],missing:['缺少检查证据','Missing evidence'],
  result_unknown:['检查结果未知','Unknown outcome'],
}
type Repository={
  repository_id:string;branch:string;expected_branch:string;commit_sha:string;worktree:string
  reviewed_worktree?:string;reviewed_sha?:string;reviewed_branch?:string;status:keyof typeof checks
  check?:{relay_event_id?:string;tool_finished_at?:string;tool_result?:string;pipeline_id?:string;report_id?:string;check_id?:string;checked_at?:string}
}
type Workspace={basis:'material_only'}|{
  partial?:boolean;truncated?:boolean;basis:'current'|'stale';requirement_ref:string;workspace_id:string;environment:string
  reviewed_snapshot_id:string;snapshot_id:string;reviewed_at:string;checked_at:string;repositories:Repository[]
}
const operations={
  add:['新增','Added'],modify:['修改','Modified'],delete:['删除','Deleted'],unchanged:['未修改','Unchanged'],
}
const reasons={
  directory:['仓库目录已替换','Checkout replaced'],head:['基准提交已变化','Base commit changed'],
  content:['文件内容或操作已变化','File content or operation changed'],scope:['文件范围已变化','Selection changed'],
  receipt:['缺少完整接收凭据','Delivery evidence missing'],unavailable:['当前文件版本不可用','Current version unavailable'],
}
type FileReview={
  status:'current'|'stale'|'unknown';reason:keyof typeof reasons|null;receipt:'native_echo'|'missing'
  reviewed_version:string;current_version:string|null;reviewed_head:string|null;current_head:string|null
  files:{path:string;op:keyof typeof operations;changed:boolean|null}[]
}
type Note = {
  files?:FileReview
  workspace?:Workspace
  reviewer:string; event_id:string; native_event_id:string; turn_id:string; version:string
  target:{row:string; daemon_id:string; session_id:string}; text:string
}
const labels = {
  waiting:['等待复核意见','Waiting for feedback'],
  result_unknown:['结果待核对，请刷新原记录','Outcome unknown. Refresh this record.'],
  human_review:['复核完成，等待你确认已读','Feedback ready for acknowledgement'],
  confirmed:['已确认已读，不代表采纳','Acknowledged, not adoption'],
  stopped:['复核失败或已停止','Review failed or stopped'],
  unavailable:['暂时无法核实复核意见。请刷新原记录，无需重新投递。','Cannot verify feedback. Refresh this record without resending.'],
}
type Reply = {request_id:string; source_row:string; state:keyof typeof labels; note?:Note}
const props=defineProps<{
  request:string; row:string; scopeKey:string; locale:'zh'|'en'
  lookup:(request:string,body:{row:string;event_id?:string})=>Promise<Reply|null>
}>()
const emit=defineEmits<{origin:[source:Omit<Note,'text'|'workspace'|'files'>]}>()
const zh=computed(()=>props.locale==='zh')
const busy=ref(false)
const status=ref<HTMLElement>()
const workspace=computed(()=>{
  const w=note.value?.workspace
  return w && (w.basis==='current'||w.basis==='stale') && w.repositories?.length ? w : undefined
})
const available=computed(()=>!!props.scopeKey && !!props.request && !!props.row)
const note=ref<Note>()
const files=computed(()=>note.value?.files)
const state=ref<Reply['state']>('waiting')
const ackPending=ref(false)
const message=computed(()=>{
  if(!available.value)return zh.value?'当前无法核实访问权限。':'Access cannot be verified.'
  if(busy.value)return zh.value?'正在核对…':'Checking…'
  if(ackPending.value)return zh.value?'已读结果待核对。请刷新原记录，无需重新投递。':'Acknowledgement unknown. Refresh this record without resending.'
  if(files.value?.status==='unknown' && state.value==='human_review')return zh.value?'文件证据待核对':'File evidence pending'
  return labels[state.value][zh.value?0:1]
})
let generation=0
async function read(confirm=false) {
  if (busy.value || !available.value || (confirm && (!note.value || state.value!=='human_review' || files.value?.status==='unknown'))) return
  const restoreFocus=confirm && status.value?.parentElement?.contains(document.activeElement)
  const seq=++generation
  const shown=note.value
  if(confirm)ackPending.value=true
  busy.value=true
  note.value=undefined
  state.value='waiting'
  try {
    const r=await props.lookup(props.request,{row:props.row,...(confirm && shown?{event_id:shown.event_id}:{})})
    if (seq!==generation) return
    if (!r || r.request_id!==props.request || r.source_row!==props.row || !Object.prototype.hasOwnProperty.call(labels,r.state)) {
      state.value='unavailable'
      return
    }
    if (r.state==='confirmed' || r.state==='human_review') {
      const n=r.note
      if ((n?.files && (n.workspace || !['current','stale','unknown'].includes(n.files.status) ||
            !n.files.files?.length || (n.files.status!=='unknown' && n.files.receipt!=='native_echo'))) ||
          !n?.version || !n.event_id || !n.native_event_id || !n.turn_id || !n.target?.session_id ||
          !n.target.daemon_id || !n.target.row || !n.reviewer || !n.text ||
          (confirm && (shown?.version!==n.version || shown.event_id!==n.event_id || r.state!=='confirmed' ||
            shown.native_event_id!==n.native_event_id || shown.turn_id!==n.turn_id ||
            shown.target.row!==n.target.row || shown.target.daemon_id!==n.target.daemon_id ||
            shown.target.session_id!==n.target.session_id || shown.text!==n.text))) {
        state.value='unavailable'
        return
      }
      ackPending.value=false
      note.value=n
    }
    state.value=r.state
  } catch {
    if (seq===generation) state.value='result_unknown'
  } finally {
    if (seq===generation) {
      busy.value=false
      if (restoreFocus) {
        await nextTick()
        if (seq===generation && document.activeElement===document.body) status.value?.focus()
      }
    }
  }
}
function origin() {
  if (!note.value) return
  const {text:_,workspace:_workspace,files:_files,...source}=note.value
  emit('origin',source)
}
watch(()=>[props.scopeKey,props.request,props.row],()=>{
  const seq=++generation
  ackPending.value=false
  note.value=undefined
  busy.value=false
  state.value='unavailable'
  // Invalidate synchronously, but never query an intermediate combination
  // of account, request and row during a single parent update.
  if (available.value) void nextTick(()=>{
    if(seq===generation && available.value)void read()
  })
},{immediate:true,flush:'sync'})
onBeforeUnmount(()=>{generation++})
</script>

<template>
  <section :aria-busy="busy" :aria-label="zh?'独立复核':'Independent review'">
    <strong>{{ zh?'独立复核':'Independent review' }}</strong>
    <p ref="status" tabindex="-1" role="status">{{ message }}</p>
    <template v-if="note">
      <small>{{ note.reviewer }} · {{ note.target.session_id }} · #{{ note.event_id }}</small>
      <template v-if="files">
        <p v-if="files.status==='current'">{{ zh?'已接收所选文件，当前版本与复核时一致。':'Selected files received. The current version matches the review.' }}</p>
        <p v-else-if="files.status==='stale'"><strong>{{ zh?'仅供历史参考。请重新选择返修后的文件并发起新复核。':'Historical feedback only. Select the revised files for a new review.' }}</strong></p>
        <p v-else>{{ zh?'无法确认文件版本，请刷新原记录。':'File version unverified. Refresh this record.' }}</p>
        <p v-if="files.reason">{{ reasons[files.reason][zh?0:1] }}</p>
      </template>
      <p v-else-if="!workspace">{{ zh?'仅复核所选材料，未绑定代码版本。':'Selected materials only. No version binding.' }}</p>
      <p v-else-if="workspace.basis==='stale'"><strong>{{ zh?'版本已变化，意见仅供历史参考。':'Version changed. Historical feedback only.' }}</strong></p>
      <p v-else>{{ zh?'材料对应当前快照。未证明复核者读过代码。':'Materials match the current snapshot. Code inspection is unverified.' }}</p>
      <small v-if="files">{{ zh?'原意见 · 已读不代表采纳':'Original feedback · Acknowledgement is separate from adoption' }}</small>
      <blockquote dir="auto">{{ note.text }}</blockquote>
      <p>{{ zh?'确认仅记录已读，不会批准操作或启动返修。':'Acknowledging will not approve actions or start revisions.' }}</p>
    </template>
    <div>
      <button type="button" :disabled="busy || !available" @click="read()">{{ zh?'刷新':'Refresh' }}</button>
      <button v-if="note" type="button" @click="origin">{{ zh?'查看原事件':'View source event' }}</button>
      <button v-if="note && state==='human_review' && files?.status!=='unknown'" type="button" @click="read(true)">{{ zh?'确认已读':'Acknowledge' }}</button>
    </div>
    <details v-if="files">
      <summary>{{ zh?'文件范围与版本':'Files and versions' }} · {{ files.files.length }}</summary>
      <p v-if="files.receipt==='native_echo'">{{ zh?'目标会话的原生回显与确认预览一致。':'Native input on the target matches the confirmed preview.' }}</p>
      <p>{{ zh?'未核实复核者独立运行测试，缺少平台检查证据。':'Independent test execution is unverified. No platform evidence.' }}</p>
      <small>{{ zh?'复核时':'Reviewed' }} · {{ files.reviewed_version }}</small>
      <small>{{ zh?'当前':'Current' }} · {{ files.current_version || '—' }}</small>
      <small>{{ zh?'原基准提交':'Original base commit' }} · {{ files.reviewed_head || '—' }}</small>
      <small>{{ zh?'当前基准提交':'Current base commit' }} · {{ files.current_head || '—' }}</small>
      <article v-for="file in files.files" :key="file.path">
        <strong>{{ operations[file.op][zh?0:1] }} · <bdi>{{ file.path }}</bdi></strong>
        <small v-if="file.changed">{{ zh?'已变化或移出范围':'Changed or out of scope' }}</small>
      </article>
    </details>
    <details v-else-if="workspace">
      <summary>{{ zh?'版本与检查':'Versions and checks' }} · {{ workspace.requirement_ref }} · {{ workspace.environment }}</summary>
      <p>{{ zh?'主机观察，不能代替验收。':'Host observations only. Acceptance is separate.' }}</p>
      <p v-if="workspace.truncated">{{ zh?'仅核对了部分历史，未找到的回执仍待核对。':'History scan limited. Missing receipts remain unverified.' }}</p>
      <p v-else-if="workspace.partial">{{ zh?'部分仓库缺少回执。':'Some repositories lack receipts.' }}</p>
      <small>{{ workspace.workspace_id }} · {{ workspace.checked_at }} · {{ workspace.snapshot_id }}</small>
      <small v-if="workspace.basis==='stale'">{{ zh?'复核时':'At review' }} · {{ workspace.reviewed_at }} · {{ workspace.reviewed_snapshot_id }}</small>
      <article v-for="repo in workspace.repositories" :key="repo.repository_id">
        <strong>{{ repo.repository_id }} · {{ checks[repo.status]?.[zh?0:1] }}</strong>
        <small>{{ zh?'当前':'Current' }} · {{ repo.branch || '—' }} · {{ repo.worktree }} · {{ repo.commit_sha || '—' }}</small>
        <small v-if="repo.expected_branch!==repo.branch">{{ zh?'授权分支':'Authorized branch' }} · {{ repo.expected_branch }}</small>
        <small>{{ zh?'复核时':'At review' }} · {{ repo.reviewed_branch || '—' }} · {{ repo.reviewed_worktree || '—' }} · {{ repo.reviewed_sha || '—' }}</small>
        <p v-if="repo.check?.tool_result">{{ zh?'主机工具':'Host Tool' }} · {{ repo.check.tool_result }}</p>
        <p v-else>{{ zh?'工具回执待核对':'No verified tool receipt' }}</p>
        <small v-if="repo.check?.tool_finished_at">{{ repo.check.tool_finished_at }}</small>
        <small v-if="repo.check?.relay_event_id">{{ zh?'来源会话事件':'Source session event' }} #{{ repo.check.relay_event_id }}</small>
        <small v-if="repo.check?.check_id">{{ repo.check.check_id }} · {{ repo.check.checked_at }}
          <br>{{ zh?'流水线':'Pipeline' }} · {{ repo.check.pipeline_id }} · {{ zh?'报告':'Report' }} · {{ repo.check.report_id }}</small>
      </article>
    </details>
  </section>
</template>

<style scoped>
section { min-width:0; padding:12px; border:1px solid var(--border); border-radius:var(--radius-md); background:var(--surface); color:var(--fg); font:13px/1.5 var(--font-body); overflow-wrap:anywhere }
p,small { color:var(--fg-secondary); margin:6px 0 }
summary { cursor:pointer; padding:10px 0 }
summary:focus-visible { outline:2px solid var(--accent) }
article { border-top:1px solid var(--border); padding:8px 0 }
small { display:block; font-family:var(--font-mono) }
blockquote { white-space:pre-wrap; margin:10px 0; padding-inline-start:12px; border-inline-start:2px solid var(--accent) }
div { display:flex; flex-wrap:wrap; gap:6px }
button { font:inherit; border:0; padding:9px 12px; border-radius:var(--radius-sm); background:var(--accent-muted); color:var(--accent); cursor:pointer }
button:hover:enabled { background:var(--surface-hover) }
button:disabled { opacity:.55; cursor:default }
button:focus-visible { outline:2px solid currentColor; outline-offset:2px }
@media(max-width:480px) { button { min-height:44px } }
</style>
