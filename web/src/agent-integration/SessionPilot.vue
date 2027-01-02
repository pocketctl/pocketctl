<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  locale: 'zh' | 'en'
  scopeKey: string
  busy?: boolean
  im?: 'unbound' | 'bound' | 'subscribed' | 'result_unknown'
  checks?: string[]
  report?: {
    source: 'agent'|'host'|'platform'|'connector'
    rows: {check_id:string; status:'passed'|'failed'|'not_run'|'missing'|'stale'
      trusted:boolean; checked_at:string|null; commit_sha:string|null}[]
  }
  review?: 'select'|'waiting'|'stopped'|'result_unknown'|'human_review'
}>()
const emit = defineEmits<{
  action: [action:'bind'|'subscribe'|'unsubscribe'|'unlink'|'return'|'review']
  confirm: [checks:string[]]
}>()
const selected = ref<string[]>([])
watch(() => [props.scopeKey,props.checks],()=>{ selected.value=[] })
const zh = computed(()=>props.locale==='zh')
const labels = {
  passed:['检查通过','Check passed'], failed:['检查失败','Failed'], not_run:['未执行','Not run'],
  stale:['版本已过期','Outdated'], missing:['缺少证据','Missing evidence'],
  agent:['Agent 自述','Agent report'], host:['主机查询','Host query'],
  platform:['平台回读','Platform result'], connector:['连接器','Connector'],
  waiting:['等待复核','Awaiting review'],stopped:['已停止','Stopped'],
  result_unknown:['结果未知，请核对原记录','Unknown outcome. Check the original record.'],
  human_review:['查看意见，由你决定是否返修','Review the feedback and decide whether to revise'],
  select:['选择材料和只读复核人','Select materials and a read-only reviewer'],
}
const label = (key:keyof typeof labels)=>labels[key][zh.value?0:1]
const canReturn = computed(()=>props.report?.rows.some(r=>r.status==='failed') &&
  !props.report.rows.some(r=>r.status==='stale'))
</script>

<template>
  <div class="pilot" :aria-busy="busy">
    <fieldset v-if="im" :disabled="busy">
      <legend>{{ zh?'飞书个人提醒':'Personal Feishu alerts' }}</legend>
      <p>{{ zh?'仅提醒本会话的状态，处理时需返回 PocketCtl。':'Only this session’s status is shared. Return to PocketCtl to act.' }}</p>
      <p v-if="im==='result_unknown'" role="status">{{ label(im) }}</p>
      <button v-if="im==='unbound'" @click="emit('action','bind')">{{ zh?'绑定本人飞书':'Link my Feishu' }}</button>
      <button v-if="im==='bound'" @click="emit('action','subscribe')">{{ zh?'订阅本会话':'Subscribe to this session' }}</button>
      <button v-if="im==='subscribed'||im==='result_unknown'" @click="emit('action','unsubscribe')">{{ zh?'退订':'Unsubscribe' }}</button>
      <button v-if="im!=='unbound'" @click="emit('action','unlink')">{{ zh?'解绑并停止全部提醒':'Unlink and stop all alerts' }}</button>
    </fieldset>
    <fieldset v-if="checks?.length" :disabled="busy">
      <legend>{{ zh?'当前版本核验':'Current revision checks' }}</legend>
      <label v-for="check in checks" :key="check"><input v-model="selected" type="checkbox" :value="check"> {{ check }}</label>
      <button :disabled="!selected.length" @click="emit('confirm',[...selected])">{{ zh?'确认只读检查项':'Confirm read-only checks' }}</button>
    </fieldset>
    <fieldset v-if="report" :disabled="busy">
      <legend>{{ label(report.source) }}</legend>
      <p v-for="row in report.rows" :key="row.check_id">
        <strong>{{ row.check_id }} · {{ label(row.status) }}</strong>
        <span v-if="row.trusted && report.source==='connector'">{{ zh?' · 可信证据':' · Verified evidence' }}</span>
        <small>{{ row.checked_at || '—' }} · {{ row.commit_sha || '—' }}</small>
      </p>
      <button v-if="canReturn" @click="emit('action','return')">{{ zh?'将未满足项发回原会话':'Return gaps to the source session' }}</button>
    </fieldset>
    <fieldset v-if="review" :disabled="busy">
      <legend>{{ zh?'独立复核':'Independent review' }}</legend>
      <button v-if="review==='select'" @click="emit('action','review')">{{ label(review) }}</button>
      <p v-else role="status">{{ label(review) }}</p>
    </fieldset>
  </div>
</template>

<style scoped>
.pilot { display:grid; gap:12px; color:var(--fg); font:13px/1.5 var(--font-body); overflow-wrap:anywhere }
fieldset { min-width:0; background:var(--surface); border:1px solid var(--border); border-radius:var(--radius-md); padding:12px }
legend { font-weight:600 }
p, label, small { display:block; color:var(--fg-secondary); margin:4px 0 }
small { font-family:var(--font-mono) }
button { border:none; border-radius:var(--radius-sm); background:var(--accent-muted); color:var(--accent); padding:9px; margin:4px 6px 0 0; cursor:pointer }
button:disabled { opacity:.55; cursor:default }
button:hover:enabled { background:var(--surface-hover) }
</style>
