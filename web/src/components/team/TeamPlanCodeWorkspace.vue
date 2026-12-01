<template>
  <section class="workspace">
    <h4>{{ copyText('代码工作区') }}</h4>
    <p>{{ copyText('仓库与起点') }} · {{ code.repository }} <code>{{ code.base_sha }}</code></p>
    <p>{{ copyText('授权版本') }} · <code>{{ code.grant_revision }}</code></p>
    <template v-if="!locked && grants !== undefined">
      <p v-if="!current" role="status">{{ copyText('原授权已失效，请重新选择执行工作区授权。') }}</p>
      <label>{{ copyText('执行工作区授权') }}
        <ActionSelect><select :aria-label="copyText('执行工作区授权')" :value="current?.grant_revision ?? ''" @change="choose(($event.target as HTMLSelectElement).value)">
          <option value="" disabled>{{ copyText('请选择当前授权') }}</option>
          <option v-for="g in grants" :key="g.grant_revision" :value="g.grant_revision">{{ g.repository }} · {{ g.base_sha.slice(0, 12) }} · {{ g.grant_revision.slice(0, 12) }}</option>
        </select></ActionSelect>
      </label>
      <p v-if="!grants.length">{{ copyText('此 Agent 当前没有可用的仓库授权。') }}</p>
      <template v-if="current">
        <p>{{ copyText('本步骤允许的路径') }}</p>
        <label v-for="p in pathChoices" :key="p"><input type="checkbox" :checked="code.paths.includes(p)" @change="toggle('paths',p,($event.target as HTMLInputElement).checked)" />{{ p }}</label>
        <p>{{ copyText('本步骤允许的工具') }}</p>
        <label v-for="t in current.tools" :key="t"><input type="checkbox" :checked="code.tools.includes(t)" @change="toggle('tools',t,($event.target as HTMLInputElement).checked)" />{{ t }}</label>
      </template>
    </template>
    <p>{{ copyText('已选路径') }} · {{ code.paths.join('、') || '—' }}</p>
    <p>{{ copyText('已选工具') }} · {{ code.tools.join('、') || '—' }}</p>
  </section>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import ActionSelect from '../ActionSelect.vue'
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
import type { TeamCodeScope, TeamCodeStep } from '../../types/team'
import { matchingCodeGrant, reselectCodeGrant } from '../../types/teamPlanCode'
const props = defineProps<{code:TeamCodeStep; grants?:TeamCodeScope[]; locked:boolean}>()
const emit = defineEmits<{'update:code':[code:TeamCodeStep]}>()
const { copyText } = useTeamDeliveryText()
const current = computed(() => matchingCodeGrant(props.code, props.grants ?? []))
const pathChoices = computed(() => [...new Set([...props.code.paths, ...(current.value?.paths ?? [])])])
function choose(revision:string) {
  const grant = props.grants?.find(g => g.grant_revision === revision)
  if (grant && !props.locked) emit('update:code', reselectCodeGrant(props.code,grant))
}
function toggle(field:'paths'|'tools', value:string, checked:boolean) {
  if (!current.value || props.locked) return
  const selected = props.code[field].filter(v => v !== value)
  emit('update:code', {...props.code,[field]:checked ? [...selected,value] : selected})
}
</script>
<style scoped>
.workspace{display:grid;gap:8px;min-width:0}.workspace h4,.workspace p{margin:0}.workspace p{font-size:12px;color:var(--fg-secondary);overflow-wrap:anywhere}.workspace label{display:flex;align-items:center;gap:8px}.workspace label:has(select){display:grid}.workspace [role=status]{color:var(--fg)}
</style>
