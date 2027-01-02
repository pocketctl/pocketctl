import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { verifiedAnswer } from '../pilot/codex-final.js'
import { codexTurn } from './native.js'
import { personalPorts, type PersonalOptions } from './personal.js'
import { HandoffService } from './service.js'

const row={session_id:'s',daemon_id:'host',row:'4',agent_type:'codex',source:'terminal',
  status:'idle',control_mode:'managed',capabilities:[],cwd:'/repo',title:'source',epoch:'1',modified:'1'}
const digest=(text:string)=>createHash('sha256').update(text)
const short=(text:string)=>digest(text).digest('hex').slice(0,16)
const turn=codexTurn('s','native')
const ids={session_id:'s',turn_id:turn,source_turn_id:'native'}
const part={...ids,streaming:true,part_id:'p',stream_id:'codex:1:stream:agent_text:s:native:p'}
const prefix='codex:1:part:'+short(['s','native','p','agent_text'].join('\0'))+':'
const text='完成'
const whole={...part,final:true,revision:1,total_bytes:6,text,content_hash:short(text),event_id:prefix+'final:'+short(text)}
const answer=(id:string,payload:Record<string,unknown>)=>({id,event_type:'agent_text',payload})
const done={id:'16',event_type:'turn_status',payload:{...ids,turn_status:'completed',
  event_id:'turn:'+digest(turn).digest('base64url').slice(0,16)+':status:completed'}}
const first=answer('15',whole)

// Synthetic hot rows. Exercise the production selector, shared verifier and public catalog.
// Candidate SQL sees only the final head. Verification reads the entire turn.
function unexpected():never{throw Error('unexpected dispatch')}
async function catalog(rows:ReturnType<typeof answer>[],revoke=false){
  let revision='granted'
  const ports=personalPorts({
    pool:{query:async(sql:string)=>({rows:sql.includes('WITH recent')?
      rows.filter(r=>r.id==='15').map(r=>({...r,session_id:'s'})):[row]})} as unknown as PersonalOptions['pool'],
    router:{isTeamDaemonOnline:()=>true,registerClient:unexpected,unregisterClient:unexpected,handleClientMessage:unexpected},
    grant:()=>({revision,hosts:['host'],sources:['terminal'],allow:['handoff']}),
    inspect:async()=>[],
    readCodexFinal:async(_,input)=>{
      expect(input).toMatchObject({event:'15',turn,native:'native',host:'host',session:'s',row:'4',user:1})
      const result=verifiedAnswer(input,rows)
      if(revoke)revision='revoked'
      return result
    }
  })
  return (await new HandoffService({...ports,history:async()=>[]}).catalog(1,row)).materials
}
const expected=[{event_id:'15',section:'done',reviewable:true,text,turn_id:turn}]
test('first CLI full answer needs independent completion, not another user turn',async()=>{
  expect(await catalog([first])).toEqual([])
  expect(await catalog([first,done])).toEqual(expected)
  await expect(catalog([first,done],true)).rejects.toThrow('changed')
})
test('non-empty text alone cannot bypass conflicts or missing evidence',async()=>{
  for(const patch of [{text:'替换'},{revision:2},{source_turn_id:'other'},{secret:true},{total_bytes:5}]){
    expect(await catalog([answer('15',{...whole,...patch}),done])).toEqual([])
  }
  expect(await catalog([first,done,{...done,id:'17'}])).toEqual([])
})
test('live compact final requires both matching UTF-8 parts',async()=>{
  const one=answer('13',{...part,text:'完',revision:1,event_id:prefix+'1:'+short('完')})
  const two=answer('14',{...part,text:'成',revision:2,chunk_seq:1,byte_offset:3,
    event_id:prefix+'2:'+short(text),previous_event_id:one.payload.event_id})
  const end=answer('15',{...whole,text:undefined,revision:3,chunk_seq:2,byte_offset:6,
    replace:true,previous_event_id:two.payload.event_id})
  expect(await catalog([one,two,end,done])).toEqual(expected)
  expect(await catalog([two,end,done])).toEqual([])
})
