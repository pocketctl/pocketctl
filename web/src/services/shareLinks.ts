import { useAuth } from '../composables/useAuth'
import { getRelayOrigin } from '../composables/useEnv'
export type Access = 'self' | 'public'
export interface ShareMatch { original:string; replacement:string }
export interface ShareTurn {
  id:string; version:string; time:string; question:string; answer:string; tools:string[]; matches:ShareMatch[]
}
export interface ShareSettings {
  title:string; access:Access; ttl_seconds:number; redact:boolean; confirmed:boolean; turns:Pick<ShareTurn,'id'|'version'>[]
}
export interface ShareLink { access?:Access; turn_count?:number; redacted?:boolean; session_title?:string; id:string; session_id:string; title:string; created_at:string; expires_at:string; status:'active'|'revoked'|'expired'; server_time:string; url?:string }
export class ShareAPIError extends Error { constructor(public status:number){super(`HTTP ${status}`)} }
async function request<T>(path:string,method='GET',body?:unknown):Promise<T>{
  const {accessToken,doRefreshToken,user}=useAuth()
  const origin=getRelayOrigin(),owner=user.value?.id
  const current=()=>origin===getRelayOrigin()&&owner===user.value?.id
  const send=()=>fetch(`${origin}${path}`,{method,cache:'no-store',credentials:'include',signal:AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${accessToken.value}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})
  let response=await send()
  if(response.status===401&&await doRefreshToken()){if(!current())throw new Error("share identity changed");response=await send()}
  if(!current())throw new Error("share identity changed")
  if(!response.ok)throw new ShareAPIError(response.status)
  const result=await response.json()
  const valid=(link:ShareLink)=>link&&typeof link.id==='string'&&typeof link.session_id==='string'&&typeof link.title==='string'&&['active','expired','revoked'].includes(link.status)&&[link.created_at,link.expires_at,link.server_time].every(time=>typeof time==='string'&&Number.isFinite(Date.parse(time)))&&(!link.url||/^https?:\/\//.test(link.url))
  if(path.endsWith('/share-turns')){
    if(!Array.isArray(result.turns)||!result.turns.every((r:ShareTurn)=>r&&typeof r.id==='string'&&typeof r.version==='string'&&typeof r.question==='string'&&typeof r.answer==='string'&&Array.isArray(r.tools)&&Array.isArray(r.matches))||
       (result.next!==undefined&&(typeof result.next!=='string'||!result.next||!result.turns.length)))throw new Error('invalid share turns')
  }else if(path.endsWith('/share-title')){
    if(typeof result.title!=='string'||!Array.isArray(result.matches))throw new Error('invalid title')
  }else if(path.startsWith('/api/share-links?')||path==='/api/share-links'){
    if(!Array.isArray(result.links)||result.links.length>100||!result.links.every(valid)||!Number.isFinite(Date.parse(result.server_time)))throw new Error('invalid share list')
  }else if(!valid(result))throw new Error('invalid share record')
  return result
}
const base=(id:string)=>`/api/sessions/${encodeURIComponent(id)}/share-`
export const shareLinksAPI={
  async turns(sessionId:string,signal:AbortSignal){
    const rows:ShareTurn[]=[], seen=new Set<string>()
    let cursor:string|undefined
    do {
      signal.throwIfAborted()
      const page:{turns:ShareTurn[];next?:string}=await request(base(sessionId)+'turns','POST',{cursor})
      for(const turn of page.turns){
        if(seen.has(turn.id))throw new Error('duplicate share turn')
        seen.add(turn.id)
        rows.push(turn)
      }
      cursor=page.next
    } while(cursor)
    return rows
  },
  title:(id:string,title:string)=>request<{title:string;matches:ShareMatch[]}>(base(id)+'title','POST',{title}),
  configure:(id:string,requestId:string,settings:ShareSettings)=>request<ShareLink>(base(id)+'options','POST',{...settings,request_id:requestId}),
  lookup:(id:string,requestId:string)=>request<ShareLink>(base(id)+'request','POST',{request_id:requestId}),
  list:(sessionId?:string)=>request<{links:ShareLink[];server_time:string}>(`/api/share-links${sessionId?`?session_id=${encodeURIComponent(sessionId)}`:''}`),
  create:(sessionId:string,requestId:string)=>request<ShareLink>(`/api/sessions/${encodeURIComponent(sessionId)}/share-link`,'POST',{request_id:requestId}),
  get:(id:string)=>request<ShareLink>(`/api/share-links/${encodeURIComponent(id)}`),
  url:(id:string)=>request<ShareLink>(`/api/share-links/${encodeURIComponent(id)}/url`),
  revoke:(id:string)=>request<ShareLink>(`/api/share-links/${encodeURIComponent(id)}`,'DELETE'),
}
