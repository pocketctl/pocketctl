import {it,expect,vi} from 'vitest'
import {verifyPacket,sha} from './review-files.js'
import {fileVersion} from '../agent-integration/review-files.js'
import {projectUsageCall} from '../usage-analytics/call-projector.js'
it('recomputes the host manifest, byte counts and preview content',()=>{
  const manifest={directory:sha('dir'),head:'a'.repeat(40),files:[{path:'a',op:'add' as const,bytes:3,sha256:sha('猫')}]}
  const packet={manifest,version:fileVersion(manifest),text:['猫']}
  expect(verifyPacket(packet).suffix).toContain('猫')
  expect(()=>verifyPacket({...packet,text:['豹']})).toThrow()
  expect(()=>verifyPacket({...packet,text:[]})).toThrow()
  expect(()=>verifyPacket({...packet,version:sha('other')})).toThrow()
  manifest.files[0].bytes=1
  expect(()=>verifyPacket({...packet,version:fileVersion(manifest)})).toThrow()
})
it('does not attribute child tool calls to the pilot root',async()=>{
  vi.stubEnv('POCKETCTL_PILOT_LOCAL','1')
  const query=vi.fn()
  try{
    for(const payload of [{agent_id:'child'},{is_subagent:true},{actor_scope:'subagent'}])
      await projectUsageCall({query},{eventType:'tool_call',sessionId:'s',userId:1,payload} as any,1)
    expect(query).not.toHaveBeenCalled()
  }finally{vi.unstubAllEnvs()}
})
