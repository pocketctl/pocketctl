import { useAuth } from '../composables/useAuth'
import { getRelayOrigin } from '../composables/useEnv'
export type Access = 'self' | 'public'
export interface ShareMatch { original:string; replacement:string }
type TurnRef={id:string;version:string;time:string}
type TurnPage={turns:ShareTurn[];next?:string;refs?:TurnRef[]}
export interface ShareTurn {
  deferred?:boolean;found?:boolean
  id:string; version:string; time:string; question:string; answer:string; tools:string[]; matches:ShareMatch[]
}
export interface ShareSettings {
  title:string; access:Access; ttl_seconds:number; redact:boolean; confirmed:boolean; turns:Pick<ShareTurn,'id'|'version'>[]
}
export interface ShareLink { access?:Access; turn_count?:number; redacted?:boolean; session_title?:string; id:string; session_id:string; title:string; created_at:string; expires_at:string; status:'active'|'revoked'|'expired'; server_time:string; url?:string }
export class ShareAPIError extends Error { constructor(public status:number){super(`HTTP ${status}`)} }
async function request<T>(path:string,method='GET',body?:unknown,signal?:AbortSignal):Promise<T>{
  const {accessToken,doRefreshToken,user}=useAuth()
  const origin=getRelayOrigin(),owner=user.value?.id
  const current=()=>origin===getRelayOrigin()&&owner===user.value?.id
  const send=()=>fetch(`${origin}${path}`,{method,cache:'no-store',credentials:'include',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${accessToken.value}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})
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
async function turnPage(sessionId:string,refs:ShareTurn[],mode:'preview'|'detail'|'review'|'search',
                        signal:AbortSignal,cursor?:string,query?:string){
  const payload={mode,refs:refs.map(({id,version})=>({id,version})),cursor,query}
  const page=await request<TurnPage>(base(sessionId)+'turns','POST',payload,signal)
  const expected=new Map(refs.map(t=>[t.id,t.version]))
  if(!page.turns.length || page.turns.some(t=>expected.get(t.id)!==t.version) ||
    (mode==='preview' && (page.next||page.turns.length!==refs.length))) throw new Error('invalid share page')
  return page
}
export const shareLinksAPI={
  turnPage,
  async scan(sessionId:string,refs:ShareTurn[],mode:'review'|'search',signal:AbortSignal,query?:string){
    const result=new Map<string,ShareMatch[]>()
    for(let i=0;i<refs.length;i+=20){
      const batch=refs.slice(i,i+20)
      let cursor:string|undefined
      do {
        signal.throwIfAborted()
        const page=await turnPage(sessionId,batch,mode,signal,cursor,query)
        for(const t of page.turns){
          if(mode==='review')result.set(t.id,[...(result.get(t.id)??[]),...t.matches])
          else if(t.found)result.set(t.id,[])
        }
        cursor=page.next
      } while(cursor)
    }
    return result
  },
  async turns(sessionId:string,signal:AbortSignal){
    const rows:ShareTurn[]=[], seen=new Set<string>()
    let cursor:string|undefined
    do {
      signal.throwIfAborted()
      const page:TurnPage=await request(base(sessionId)+'turns','POST',cursor?{cursor}:{mode:'index'},signal)
      if(page.refs){
        if(cursor||page.next||!Array.isArray(page.refs)||new Set(page.refs.map(t=>t.id)).size!==page.refs.length||
          page.refs.some(t=>!t.id||!t.version||!Number.isFinite(Date.parse(t.time))))throw new Error('invalid share index')
        return page.refs.map((r):ShareTurn=>({...r,deferred:true,question:'',answer:'',tools:[],matches:[]}))
      }
      // Relay versions predating the index protocol only return inline turns.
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
