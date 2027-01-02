<template>
  <div class="pilot-view">
    <ExecutionBoard v-if="route.path === '/board' && pilot.has('board.read')"
      :key="identity" :identity="identity" :source="source" />
    <template v-else-if="route.path === '/workspace' && pilot.has('workspace.read')">
      <p v-if="offline" role="status">{{ locale === 'zh' ? '离线导入 · 仅供回查，无法调用主机' : 'Offline import · history only, host calls unavailable' }}</p>
      <WorkspaceLite :key="identity" :client="workspace" :lang="locale === 'zh' ? 'zh' : 'en'" />
    </template>
    <p v-else role="status">{{ t(pilot.failure.value === 'unavailable' ? 'pilot.unverified' : 'pilot.unavailable') }}</p>
  </div>
</template>
<script setup lang="ts">
import { inject, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ExecutionBoard from './ExecutionBoard.vue'
import WorkspaceLite from '../workspace/WorkspaceLite.vue'
import type { WorkspaceClient } from '../workspace/model'
import { useLocale } from '../composables/useLocale'
import { useAuth } from '../composables/useAuth'
import { pilotKey } from '../composables/usePilot'
import { getRelayOrigin } from '../composables/useEnv'
import { workspaceReader } from '../board/workspace'
import { boardSource } from '../board/source'
import { organizationRequest } from '../services/sessionOrganization'

const pilot = inject(pilotKey)!
const { identity } = pilot
const { t, locale } = useLocale()
const { user,accessToken } = useAuth()
const offline = ref(false)
const route = useRoute()
const router = useRouter()
const source = boardSource(async()=>{
  const g = await pilot.refresh()
  return g?.allow.includes('board.read') ? g : null
},()=>user.value?.id,{
  workspace:()=>workspaceReader(workspace),
  personalTiming:(host,id,row)=>organizationRequest('/api/pilot/board/'+encodeURIComponent(id)+'/timing?'+new URLSearchParams({daemon_id:host,row})),
  links:()=>organizationRequest('/api/pilot/board/links?coverage=1'),
  timing:(team,task)=>organizationRequest('/api/team/teams/'+encodeURIComponent(team)+'/tasks/'+encodeURIComponent(task)+'/board-timing')
})
async function host<T>(op:string,body:object):Promise<T>{
  const key = identity.value
  if(!key || !pilot.has('workspace.read')) throw Error('denied')
  const res = await fetch(getRelayOrigin()+'/api/pilot/workspace/'+op,{
    method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+accessToken.value,'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  if (!res.ok) throw Object.assign(Error('unavailable'), { status:res.status })
  const value = await res.json()
  if(key!==identity.value) throw Error('changed')
  offline.value = res.headers.get('X-Workspace-Mode') === 'offline'
  return value
}
const workspace:WorkspaceClient = {
  list:()=>host('list',{}),check:workspace_id=>host('check',{workspace_id}),
  history:workspace_id=>host('history',{workspace_id}),skills:workspace_id=>host('skills',{workspace_id}),
  preview:selection=>host('preview',{selection}),confirm:(selection,fingerprint)=>host('confirm',{selection,fingerprint}),
  read:(workspace_id,request_id)=>host('read',{workspace_id,request_id}),
  async openSession(b){
    const live = await workspace.check(b.workspace_id)
    if(!b.row || live.row!==b.row || live.revision!==b.revision || live.daemon_id!==b.daemon_id || live.session_id!==b.session_id) throw Error('changed')
    await router.push({path:'/session/'+encodeURIComponent(b.session_id),query:{daemon_id:b.daemon_id,row:b.row}})
  }
}
</script>
<style scoped>.pilot-view { min-width:0; height:100%; overflow:auto; padding:16px; overflow-wrap:anywhere }</style>
