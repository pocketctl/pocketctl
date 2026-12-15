import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { useWebSocket } from './useWebSocket'
import { useAuth } from './useAuth'
import { getRelayWs } from './useEnv'

export interface ZcodeQuotaWindow { id:'five_hour'|'week'; remaining_percent:number|null; resets_at:number|null }
export interface RecentReset {kind:'FIVE_HOUR'|'WEEK';occurred_at:number}
export interface ZcodeResetCard {reset_type:'FIVE_HOUR'|'WEEK';available_count:number;expires_at:number[]}
export interface ZcodeQuotaSnapshot { binding_required?:boolean; reset_supported?:boolean;reset_cards?:{recent_uses?:RecentReset[];status:'ok'|'unavailable'|'authentication_required';cards:ZcodeResetCard[]|null}; kind:'zcode_quota'; scope_id:string; observed_at:string; status:'ok'|'not_configured'|'unsupported'; level:string; windows:ZcodeQuotaWindow[] }
export function parseZcodeQuota(value:any):ZcodeQuotaSnapshot|null {
  if(value?.kind!=='zcode_quota'||typeof value.scope_id!=='string'||!Number.isFinite(Date.parse(value.observed_at))||!['ok','not_configured','unsupported'].includes(value.status)||!['','lite','pro','max'].includes(value.level)||!Array.isArray(value.windows)||value.windows.length!==2)return null
  const ids=new Set<string>()
  for(const w of value.windows){
    if(!w||!['five_hour','week'].includes(w.id)||ids.has(w.id)||(w.remaining_percent!==null&&(typeof w.remaining_percent!=='number'||!Number.isFinite(w.remaining_percent)||w.remaining_percent<0||w.remaining_percent>100))||(w.resets_at!==null&&(!Number.isSafeInteger(w.resets_at)||w.resets_at<=0||w.resets_at>253402300799)))return null
    if(value.status!=='ok'&&(w.remaining_percent!==null||w.resets_at!==null))return null
    ids.add(w.id)
  }
  const r=value.reset_cards
  if(r!=null&&(!['ok','unavailable','authentication_required'].includes(r.status)||(r.status==='ok'&&(!Array.isArray(r.cards)||r.cards.length!==2||new Set(r.cards.map((c:any)=>c.reset_type)).size!==2||!r.cards.every((c:any)=>['FIVE_HOUR','WEEK'].includes(c.reset_type)&&Number.isSafeInteger(c.available_count)&&c.available_count>=0&&c.available_count<=10000&&Array.isArray(c.expires_at)&&c.expires_at.length<=64&&c.expires_at.length<=c.available_count&&c.expires_at.every((n:any)=>Number.isSafeInteger(n)&&n>0&&n<=253402300799))))))return null
  const recent = r?.recent_uses
  const validRecent = r?.status === 'ok' && Array.isArray(recent) && recent.length <= 2 &&
    recent.every(e => ['FIVE_HOUR','WEEK'].includes(e?.kind) && Number.isSafeInteger(e.occurred_at) && e.occurred_at > 0 && e.occurred_at <= 253402300799) &&
    new Set(recent.map(e => e.kind)).size === recent.length
  return {binding_required:value.status==='unsupported' && value.binding_required===true,reset_supported:value.reset_supported===true,reset_cards:r==null?undefined:{...(validRecent ? {recent_uses:recent.map(({kind,occurred_at}:RecentReset)=>({kind,occurred_at}))} : {}),status:r.status,cards:r.status==='ok'?r.cards.map((c:any)=>({reset_type:c.reset_type,available_count:c.available_count,expires_at:[...c.expires_at]})):null},kind:'zcode_quota',scope_id:value.scope_id,observed_at:value.observed_at,status:value.status,level:value.level,windows:value.windows.map((w:ZcodeQuotaWindow)=>({id:w.id,remaining_percent:w.remaining_percent,resets_at:w.resets_at}))}
}

export function useZcodeQuota(options:Ref<{daemonId:string;online?:boolean}>) {
  const {connected,daemons,send,onEvent}=useWebSocket(),{user}=useAuth()
  const snapshot=ref<ZcodeQuotaSnapshot|null>(null),loading=ref(false),failed=ref(false),now=ref(Date.now())
  const online=computed(()=>connected.value&&(daemons.value.get(options.value.daemonId)?.online??options.value.online??true))
  const stale=computed(()=>!!snapshot.value&&(!online.value||failed.value||now.value-Date.parse(snapshot.value.observed_at)>120000||snapshot.value.windows.some(w=>w.resets_at!==null&&w.resets_at*1000<=now.value)||snapshot.value.reset_cards?.cards?.some(c=>c.expires_at.some(n=>n*1000<=now.value))))
  let mounted=false,identity='',request='',lastRead=0
  let timeout:ReturnType<typeof setTimeout>|undefined,tick:ReturnType<typeof setInterval>|undefined,stop:(()=>void)|undefined
  const key=()=>`${user?.value?.id??''}|${getRelayWs()}|${options.value.daemonId}`
  function cancel(){request='';loading.value=false;clearTimeout(timeout)}
  function reset(){cancel();snapshot.value=null;failed.value=false;identity=key();lastRead=0}
  function refresh(force=false){
 if(force===true)cancel()
    if(identity!==key())reset()
    if(!mounted||!user?.value?.id||!options.value.daemonId||!online.value||loading.value||document.visibilityState==='hidden')return
    const id=crypto.randomUUID();request=id;loading.value=true;lastRead=Date.now()
    if(!send({type:'read_zcode_quota',daemon_id:options.value.daemonId,request_id:id})){cancel();failed.value=true;return}
    timeout=setTimeout(()=>{if(request===id){cancel();failed.value=true}},22000)
  }
  function receive(msg:any){
    if(identity!==key()){reset();return}
    if(!request||msg.request_id!==request||!['invocation_result','error'].includes(msg.type))return
    if(msg.daemon_id!==options.value.daemonId&&msg.type!=='error')return
    cancel()
    const parsed=msg.error?null:parseZcodeQuota(msg.invocation)
    if(parsed){snapshot.value=parsed;failed.value=false;now.value=Date.now()}
    else {failed.value=true;if(['forbidden','quota_account_changed','quota_credentials_unavailable','quota_authentication_required'].includes(msg.error))snapshot.value=null}
  }
  watch(key,()=>{reset();refresh()})
  watch(online,value=>{if(value)refresh();else cancel()})
  function visible(){now.value=Date.now();if(document.visibilityState==='hidden')cancel();else refresh()}
  onMounted(()=>{mounted=true;identity=key();stop=onEvent(receive);document.addEventListener('visibilitychange',visible);refresh();tick=setInterval(()=>{now.value=Date.now();if(now.value-lastRead>=60000)refresh()},1000)})
  onUnmounted(()=>{mounted=false;cancel();clearInterval(tick);stop?.();document.removeEventListener('visibilitychange',visible)})
  return {snapshot,loading,failed,online,stale,refresh}
}
