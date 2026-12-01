import {describe,expect,it} from 'vitest'
import {candidateForProvider} from '../team/agent-offers.js'

describe('Team Codex Context admission',()=>{
 const core=['team_collaboration_dispatch_v1','team_collaboration_context_v1']
 const daemon={daemon_id:'local',hostname:'local',status:'online',agents:[{type:'codex',manageable:true},{type:'claude-code',manageable:true}]}
 for(const mode of ['fresh','idle'])it(`admits proven ${mode} Context`,()=>{
  expect(candidateForProvider({...daemon,collaboration_capabilities:[...core,`team_codex_context_${mode}_v1`]},'codex','t').availability).toBe('online')
 })
 it('requires provider-specific proof even on an online managed daemon',()=>{
  expect(candidateForProvider({...daemon,collaboration_capabilities:core},'codex','t').availability).toBe('unsupported')
  expect(candidateForProvider({...daemon,collaboration_capabilities:core},'claude-code','t').availability).toBe('online')
 })
})
