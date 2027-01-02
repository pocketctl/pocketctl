import {createHash} from 'node:crypto'

// Matches internal/turn.LogicalTurnID for root Codex input only. Native IDs
// are distinct from the logical turn and the sequential Relay event row.
export function codexTurn(thread:string,native:string){
  return 'turn:v1:codex:'+createHash('sha256').update([thread,'','native',native].join('|')).digest('base64url')
}

interface Echo {
  request_id:string; msg_id:string; event_id:string; source_turn_id:string; turn_id:string; text:string
}
export function verifiesInput(thread:string,request:string,turn:string,digest:string,p:Echo){
  return !!thread && !!request && !!turn && !!p && typeof p.source_turn_id==='string' && !!p.source_turn_id &&
    p.request_id===request && p.msg_id===request && p.event_id==='native-input:'+request &&
    p.turn_id===turn && codexTurn(thread,p.source_turn_id)===turn && typeof p.text==='string' &&
    createHash('sha256').update(p.text).digest('hex')===digest
}

// Offline acceptance helper for the restricted snapshot produced by E's
// thread/read client. Never expose an HTTP endpoint accepting such a snapshot.
type NativeTurn={ID:string;Items:{type:string;clientId?:string;content?:{type:string;text?:string}[]}[]}
export function verifiesThread(snapshot:{ID:string;Turns:NativeTurn[]},thread:string,request:string,
  turn:string,digest:string,echo:Echo){
  if(!verifiesInput(thread,request,turn,digest,echo) || snapshot.ID!==thread)return false
  const messages=snapshot.Turns.flatMap(t=>t.Items.filter(i=>i.type==='userMessage')
    .map(item=>({id:t.ID,item})))
  const hits=messages.filter(({item})=>item.clientId===request)
  if(hits.length!==1 || hits[0].id!==echo.source_turn_id)return false
  const matches=messages.filter(({item})=>item.content?.length===1 &&
    item.content[0].type==='text' && item.content[0].text===echo.text)
  return matches.length===1 && matches[0]===hits[0]
}
