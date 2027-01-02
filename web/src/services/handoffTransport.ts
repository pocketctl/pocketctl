import { verifyFilePreview } from './handoffFiles'
import type { Catalog, HandoffClient, RecordView } from './sessionHandoff'
import { useAuth } from '../composables/useAuth'
import { getRelayOrigin } from '../composables/useEnv'

/** Install only inside an authenticated scope. A write must never be replayed by token refresh. */
export function handoffTransport(options: Pick<HandoffClient,'available'|'open'|'scope'>): HandoffClient {
  const { accessToken } = useAuth()
  async function request<T>(method: 'catalog'|'submit'|'check'|'files', body: unknown): Promise<T> {
    const scope=options.scope
    const origin=getRelayOrigin()
    const token=accessToken.value
    if(!scope || !token) throw Error('denied')
    const controller=new AbortController()
    const timer=setTimeout(()=>controller.abort(),20000)
    try {
      const response=await fetch(origin+(method==='files'?'/api/pilot/review-files':'/api/session-handoffs/'+method),{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        cache:'no-store',redirect:'error',signal:controller.signal,body:JSON.stringify(body)
      })
      if(response.status===401 || response.status===403) throw Error('denied')
      if(method==='files' && response.status===404)throw Error('unavailable')
      if(method==='files' && response.status===413)throw Error('overflow')
      if(response.status===409) throw Error('changed')
      if(!response.ok) throw Error('unconfirmed')
      const value=await response.json()
      // A successful POST may already have been claimed. Discard the stale
      // response, but keep the original ID for an authenticated catalog read.
      if(scope!==options.scope || origin!==getRelayOrigin() || token!==accessToken.value)
        throw Error(method==='submit'?'unconfirmed':'changed')
      return value as T
    } finally { clearTimeout(timer) }
  }
  return {
    get scope(){return options.scope},
    available:source=>options.available(source),
    open:(target,source)=>options.open(target,source),
    catalog:source=>request<Catalog>('catalog',{source}),
    async reviewFiles({daemon_id,session_id,row,revision}){
      if(!daemon_id || !session_id || !revision || typeof row!=='string' || !/^[1-9][0-9]{0,18}$/.test(row))throw Error('changed')
      const scope=options.scope,token=accessToken.value,origin=getRelayOrigin()
      const preview=await verifyFilePreview(await request('files',{daemon_id,session_id,row,revision}))
      if(scope!==options.scope || token!==accessToken.value || origin!==getRelayOrigin())throw Error('changed')
      return preview
    },
    submit:action=>request<RecordView>('submit',action),
    check:(source,request_id)=>request<RecordView>('check',{source,request_id})
  }
}
