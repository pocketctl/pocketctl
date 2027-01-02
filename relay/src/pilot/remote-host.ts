import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import type pg from 'pg'
import {authorize, decimal} from '../session-progress/history.js'
import {fileVersion, type FileSnapshot} from '../agent-integration/review-files.js'
import {validObservation, type Observation} from './observation.js'
import {grant,liveExpiry} from './policy.js'

export const probeType='pilot_host_check_v1'
export const resultType='pilot_host_result_v1'
type Endpoint={daemon_id:string,session_id:string,row:string}
type Binding={User:string,Host:string,Session:string,Row:string,Source:string,Revision:string,Generation:string,
  Enrollment:string,Key:string,Expires:number}
export interface ProbePeer {
  connection:string
  current():boolean
  send(data:object):void
}
type Sample={challenge?:boolean,empty?:boolean,link?:string,observation:Observation,files:null|{manifest:Omit<FileSnapshot,'version'>,version:string}}
const digest=/^[a-f0-9]{64}$/
export function binding(user:number,p:Endpoint){
  return bindingBatch(user)(p)
}

// Synchronous batch only. Load again after each asynchronous boundary.
export function bindingBatch(user:number,boardRevision?:string){
  if(process.env.POCKETCTL_PILOT_REMOTE_READ!=='1'||process.env.POCKETCTL_PILOT_LOCAL==='1')throw Error('off')
  const path=process.env.POCKETCTL_PILOT_REMOTE_BINDINGS!
  const dir=lstatSync(dirname(path)),file=lstatSync(path)
  if(!dir.isDirectory()||!file.isFile()||file.size>65536||realpathSync(path)!==path||
    file.uid!==process.getuid?.()||dir.uid!==file.uid||(file.mode&0o777)!==0o600||(dir.mode&0o777)!==0o700)throw Error('configuration')
  const rows:Binding[]=JSON.parse(readFileSync(path,'utf8'))
  const scope=grant(user)
  if(!scope.allow.includes('host.inspect')||!scope.allow.includes('review')||
     (boardRevision!==undefined && (scope.revision!==boardRevision||!scope.allow.includes('board.read'))))
    throw Error('unavailable')
  const resolve=(p:Endpoint)=>{
    const found=rows.filter(b=>b.User===String(user)&&b.Host===p.daemon_id&&b.Session===p.session_id)
    const r=found[0]
    if(found.length!==1||r.Row!==p.row||!decimal(r.Row)||!digest.test(r.Key)||!r.Generation||typeof r.Generation!=='string'||
       !liveExpiry(r.Expires)||!['terminal','daemon'].includes(r.Source)||
       (r.Enrollment!==''&&(!digest.test(r.Enrollment)||r.Source!=='terminal'))||
       !scope.hosts.includes(r.Host)||!scope.sources.includes(r.Source)||
       !r.Revision||scope.revision!==r.Revision)throw Error('unavailable')
    return r
  }
  // Never pass the MAC key or enrollment material to SQL. Ambiguous,
  // expired or unrelated rows must not consume a Board pagination slot.
  return Object.assign(resolve,{boardEndpoints(){
    if(!boardRevision)return []
    return rows.flatMap(row=>{
      if(row?.User!==String(user))return []
      const endpoint={daemon_id:row.Host,session_id:row.Session,row:row.Row}
      try{
        const b=resolve(endpoint)
        if((b.Source==='terminal')!==!!b.Enrollment)return []
        return [{...endpoint,source:b.Source,generation:b.Generation}]
      }catch{return []}
    })
  }})
}
function mac(key:string,domain:string,id:string,body:string){
  return createHmac('sha256',Buffer.from(key,'hex')).update([domain,id,body].join('\n')).digest('hex')
}

// Correlate to this live authenticated registration. No generic browser forwarding,
// historical replay, durable spool, or fallback to a local inspector.
export class HostChecks {
  private pending=new Map<string,{connection:string,finish:(msg?:any)=>void}>()
  receive(connection:string,msg:any){
    const p=this.pending.get(msg.request_id)
    if(p&&p.connection===connection)p.finish(msg)
  }
  disconnect(connection:string){for(const p of this.pending.values())if(p.connection===connection)p.finish()}
  async inspect(pool:pg.Pool,user:number,endpoint:Endpoint,peer:ProbePeer,correlation?:{request_id:string,expires:number}){
    const b=binding(user,endpoint)
    const current=()=>peer.current()&&JSON.stringify(binding(user,endpoint))===JSON.stringify(b)
    const check=async()=>{
      if(!current())throw Error('unavailable')
      const a=await authorize(pool,user,b.Session,b.Host)
      if(!a||a.managed_by_team||a.session_id!==b.Session||String(a.id)!==b.Row||a.source!==b.Source||a.agent_type!=='codex')throw Error('denied')
      const res=await pool.query(`SELECT xmin::text AS ver,cwd FROM sessions WHERE user_id=$1 AND daemon_id=$2
        AND id=$3 AND session_id=$4 AND source=$5 AND control_mode='managed' AND agent_type='codex'
        AND parent_session_id IS NULL AND NOT coalesce(is_subagent,false)
        AND archived_at IS NULL AND sync_stopped_at IS NULL`,[user,b.Host,b.Row,b.Session,b.Source])
      if(!res.rows[0]||!current())throw Error('unavailable')
      return res.rows[0]
    }
    const before=await check()
    const {Key,Expires,...scope}=b
    const connection=peer.connection
    if(!connection||[...this.pending.values()].filter(p=>p.connection===connection).length>=2||this.pending.size>=64)throw Error('busy')
    const id=correlation?.request_id??randomUUID(),expires=correlation?.expires??Math.min(Expires,Date.now()+4000)
    if(this.pending.has(id)||!Number.isSafeInteger(expires)||expires>Date.now()+4000||expires>Expires||expires<=Date.now())throw Error('expired')
    const probe=JSON.stringify({...scope,Expires:expires,Connection:connection})
    const sample=await new Promise<Sample>((resolve,reject)=>{
      const timer=setTimeout(()=>finish(),Math.max(0,expires-Date.now()))
      const finish=(msg?:any)=>{
        clearTimeout(timer)
        this.pending.delete(id)
        try{
          if(msg?.type!==resultType||typeof msg.pilot_probe!=='string'||Buffer.byteLength(msg.pilot_probe)>16384||
            typeof msg.pilot_mac!=='string'||!digest.test(msg.pilot_mac)||
            !timingSafeEqual(Buffer.from(msg.pilot_mac),Buffer.from(mac(Key,'response',id,probe+'\n'+msg.pilot_probe))))throw Error()
          resolve(JSON.parse(msg.pilot_probe))
        }catch{reject(Error('unavailable'))}
      }
      this.pending.set(id,{connection,finish})
      try{peer.send({type:probeType,session_id:b.Session,request_id:id,pilot_probe:probe,pilot_mac:mac(Key,'request',id,probe)})}
      catch{finish()}
    })
    const r=sample.observation,packet=sample.files
    if(!validObservation(r,b.Host,b.Session)||r.cwd!==before.cwd||r.generation!==b.Generation||r.source!==b.Source||
      (r.role!=='source'&&r.role!=='review')||!!b.Enrollment!==!!packet||
      (packet&&(!packet.manifest.head||fileVersion(packet.manifest)!==packet.version)))throw Error('changed')
    const after=await check()
    if(before.ver!==after.ver)throw Error('row_changed')
    if(expires<=Date.now())throw Error('expired')
    if(!current())throw Error('changed')
    return {request_id:id,connection,challenge:sample.challenge===true,...(sample.empty===true?{empty:true}:{}),...(typeof sample.link==="string" && /^[A-Za-z0-9_-]{43}$/.test(sample.link)?{link:sample.link}:{}),observation:r,snapshot:packet?{...packet.manifest,version:packet.version}:null,
      revision:b.Revision,enrollment:b.Enrollment,current:()=>Date.now()<expires&&current()}
  }
}

export type HostReader=(pool:pg.Pool,user:number,p:Endpoint,correlation?:{request_id:string,expires:number})=>ReturnType<HostChecks['inspect']>
