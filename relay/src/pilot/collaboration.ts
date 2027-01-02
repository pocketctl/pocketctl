import {measured} from './review-trace.js'
import {remoteEnabled,remoteInspector,remoteDelivery,type DeliveryTransport} from './remote-delivery.js'
import {remoteBoardLinks,remoteLookup,type ReviewTransport} from './remote-lookup.js'
import {fileGrant,sampleFiles,sha} from './review-files.js'
import {projectReviewFiles} from '../agent-integration/review-files.js'
import {AsyncLocalStorage} from 'node:async_hooks'
import {isDeepStrictEqual} from 'node:util'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {workspaceReader} from './workspace-review.js'
import {readCodexFinal} from './codex-final.js'
import {reviewAuthorization,reviewEventPorts} from '../agent-integration/review-events.js'
import {localPilot} from './local-im.js'
import {inspect,observationKey} from './host.js'
import {dispatchPort} from './dispatch.js'
import type {FastifyInstance} from 'fastify'
import type pg from 'pg'
import {ReviewNotes, reviewAllowed} from '../agent-integration/review-notes.js'
import {personalHandoff,personalPorts,type PersonalOptions} from '../session-handoff/personal.js'
import {registerHandoffRoutes} from '../session-handoff/routes.js'
import {authorize} from '../session-progress/history.js'
import {allowed,grant} from './policy.js'
import {actor} from './routes.js'

type Ports = ConstructorParameters<typeof ReviewNotes>[1]
type Host = {
  inspect:PersonalOptions['inspect']
  review?:Ports
  remote?:ReviewTransport & Partial<DeliveryTransport>
}

// A browser cannot attest sandbox isolation, reviewer identity, or a host
// lease. A missing host adapter permits reconciliation only.
export function registerCollaboration(app:FastifyInstance,pool:pg.Pool,
  router:PersonalOptions['router'],host?:Host) {
  const rt=host?.remote
  const delivery=rt?.deliverReview && remoteEnabled()?rt as DeliveryTransport:undefined
  const options:PersonalOptions={
    readCodexFinal,
    pool,router,grant,
    filesEnabled(user,source){
      try{
        const h=source.daemon_id
        return !!host && localPilot() && h===process.env.POCKETCTL_PILOT_DAEMON &&
          allowed(user,'handoff',h,'terminal') && allowed(user,'review',h,'terminal') &&
          allowed(user,'message',h,'daemon') && !!fileGrant()
      }catch{return false}
    },
    inspect:async(user,source,hosts)=>{
      if(delivery)return remoteInspector(pool,delivery)(user,source,hosts)
      if(!host)return []
      const proofs=await host.inspect(user,source,hosts)
      return proofs.filter(p=>allowed(user,'handoff',p.daemon_id,'daemon') &&
        (p.sandbox!=='read-only'||allowed(user,'review',p.daemon_id,'daemon')))
    }
  }
  const service=personalHandoff({...options,dispatch:delivery?remoteDelivery(pool,delivery):dispatchPort(options)})
  registerHandoffRoutes(app,service,async req=>{
    const user=await actor(req,pool)
    if(!user)return null
    const caps=grant(user).allow
    return caps.includes('handoff') || caps.includes('handoff.read') ? user : null
  })
  app.post('/api/pilot/review-files',{bodyLimit:2048},async(req,reply)=>{
    reply.header('Cache-Control','no-store')
    const user=await actor(req,pool)
    const endpoint=req.body as import('../session-handoff/types.js').Identity
    try{
      if(!user||!host||!router.isTeamDaemonOnline(endpoint.daemon_id,user))throw Error('denied')
      const current=async()=>{
        const view=await personalPorts(options).read(user,endpoint,false)
        if(!view.fileReview || view.source.row!==endpoint.row)throw Error('denied')
        if(view.source.revision!==endpoint.revision)throw Error('changed')
      }
      await current()
      const {snapshot,suffix}=await sampleFiles(pool,user,endpoint,true)
      await current()
      return {snapshot,suffix}
    }catch(error){
      if(error instanceof Error && error.message==='changed')return reply.code(409).send({error:'changed'})
      return reply.code(404).send({error:'unavailable'})
    }
  })
  // An inspection is scoped to a single lookup, never reusable by a second request.
  type Sample={user:number;request:string;runtime:unknown;workspace:unknown;files:unknown;config:string;at:number;sources:string[]}
  const scope=new AsyncLocalStorage<{sample?:Sample}>()
  const config=()=>createHash('sha256').update(readFileSync(process.env.POCKETCTL_PILOT_WORKSPACE!)).digest('hex')
  const review=host?.review ?? (localPilot()&&process.env.POCKETCTL_PILOT_TICKETS ? {
    ...reviewEventPorts(pool,readCodexFinal),
    workspace:workspaceReader(router),
    async files(db,user,r){
      const {rows}=await db.query('SELECT file_pin,runtime_binding FROM session_handoffs WHERE user_id=$1 AND request_id=$2',[user,r.request_id])
      const pin=rows[0]?.file_pin
      if(!pin){
        if(rows[0]?.runtime_binding?.file_version)throw Error('changed')
        return null
      }
      const live=await sampleFiles(db,user,r.source)
      if(live.generation!==pin.primary||rows[0].runtime_binding.file_grant!==live.enrollment)throw Error('changed')
      const check=()=>ports!.authorize(db,user,r.request_id)
      const auth=await check()
      if(!auth||!isDeepStrictEqual(r,auth.record))throw Error('denied')
      const echo=await ports!.echo(db,r,auth,async()=>!!await check())
      return {pin,current:live.snapshot,received_sha256:echo?sha(echo.text):null}
    },
    async finalize(db,auth){
      const sample=scope.getStore()?.sample
      const {userId:user,record:r}=auth
      if(!sample || sample.user!==user || sample.request!==r.request_id)return false
      const {rows}=await db.query(`SELECT runtime_binding,workspace_pin,file_pin FROM session_handoffs WHERE user_id=$1
        AND request_id=$2 AND source_row=$3 AND record=$4::jsonb FOR SHARE`,[user,r.request_id,r.source.row,r])
      const row=rows[0],host=r.source.daemon_id
      if(!row||!isDeepStrictEqual(row.runtime_binding,sample.runtime)||
         !isDeepStrictEqual(row.workspace_pin,sample.workspace)||!isDeepStrictEqual(row.file_pin,sample.files)||
         (sample.files && fileGrant()!==row.runtime_binding.file_grant))return false
      for(const [i,endpoint] of [r.source,r.target].entries()){
        const b=await authorize(db,user,endpoint.session_id,host)
        if(!b||String(b.id)!==endpoint.row||b.managed_by_team||b.source!==sample.sources[i])return false
      }
      if(sample.workspace && (config()!==sample.config || !allowed(user,'workspace.read',host,'daemon') ||
         !allowed(user,'verify.read',host,'daemon')))return false
      return performance.now()-sample.at<1500 && host===process.env.POCKETCTL_PILOT_DAEMON &&
        router.isTeamDaemonOnline(host,user) && grant(user).revision===auth.grant &&
        sample.sources.every(source=>allowed(user,'review',host,source))
    },
    authorize:reviewAuthorization(async(db,user,r)=>{
      const host=r.source.daemon_id,path=process.env.POCKETCTL_PILOT_INSPECT_SOCKET
      if(!path||host!==process.env.POCKETCTL_PILOT_DAEMON||host!==r.target.daemon_id||!router.isTeamDaemonOnline(host,user))return null
      const x=await db.query('SELECT runtime_binding,workspace_pin,file_pin FROM session_handoffs WHERE user_id=$1 AND request_id=$2 FOR SHARE',[user,r.request_id])
      const pin=x.rows[0]?.runtime_binding
      if(!pin?.revision||pin.revision!==grant(user).revision||!pin.origin||!pin.reviewer||pin.origin===pin.reviewer)return null
      const at=performance.now()
      const [primary,reviewer]=await Promise.all([r.source,r.target].map(e=>inspect(path,host,e.session_id)))
      if(primary.role==='review' || !router.isTeamDaemonOnline(host,user) ||
        pin.sourceProof!==observationKey(primary) || pin.targetProof!==observationKey(reviewer) ||
        primary.generation!==pin.origin||reviewer.generation!==pin.reviewer||reviewer.role!=='review'||
        reviewer.sandbox!=='read-only'||reviewer.approval!=='never'||reviewer.mutable||primary.workspace===reviewer.workspace||
        !allowed(user,'review',host,primary.source)||!allowed(user,'review',host,reviewer.source)||grant(user).revision!==pin.revision)return null
      const files=x.rows[0].file_pin
      if(!!files!==!!pin.file_version || !!files!==!!pin.file_grant ||
         (files&&(x.rows[0].workspace_pin||files.original.version!==pin.file_version||fileGrant()!==pin.file_grant)))return null
      const local=scope.getStore()
      if(local){
        const workspace=x.rows[0].workspace_pin
        const fingerprint=workspace?config():''
        if(local.sample && (!isDeepStrictEqual(local.sample.runtime,pin)||
          !isDeepStrictEqual(local.sample.files,files)||!isDeepStrictEqual(local.sample.workspace,workspace)||local.sample.config!==fingerprint))return null
        local.sample={at,user,request:r.request_id,runtime:pin,workspace,files,config:fingerprint,sources:[primary.source,reviewer.source]}
      }
      return {primary:primary.generation,reviewer:reviewer.generation,version:reviewer.generation,grant:pin.revision,readOnly:true}
    })
  }:undefined)
  const ports:Ports|undefined=review ? {
    ...review,
    async authorize(db,user,request){
      const auth=await review.authorize(db,user,request)
      if(!auth||auth.userId!==user||!reviewAllowed(auth.record))return null
      const journal=await db.query(`SELECT 1 FROM session_handoffs WHERE user_id=$1 AND request_id=$2
        AND source_row=$3 AND record @> $4::jsonb FOR SHARE`,[user,request,auth.record.source.row,auth.record])
      if(!journal.rowCount)return null
      for(const endpoint of [auth.record.source,auth.record.target]){
        const b=await authorize(db,user,endpoint.session_id,endpoint.daemon_id)
        if(!b||String(b.id)!==endpoint.row||b.managed_by_team||!allowed(user,'review',b.daemon_id,b.source))return null
      }
      return auth
    }
  }:undefined
  const notes=ports && new ReviewNotes(pool,ports)
  app.get('/api/pilot/board/links',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store')
    const user=await actor(req,pool)
    if(!user)return reply.code(404).send()
    const revision=grant(user).revision
    if(!revision || !grant(user).allow.includes('board.read'))return reply.code(404).send()
    if(process.env.POCKETCTL_PILOT_REMOTE_READ==='1'){
      if(!host?.remote||localPilot())return reply.code(404).send()
      const remote=host.remote
      try{
        let partial=false
        const links=await measured('board',()=>remoteBoardLinks(pool,remote,user,revision,()=>{partial=true}))
        if((req.query as {coverage?:string})?.coverage==='1')return {links,partial}
        if(partial)reply.header('X-Pilot-Coverage','partial')
        return links
      }
      catch{return reply.code(503).send({error:'unavailable'})}
    }
    if(!ports)return reply.code(404).send()
    const db={query:pool.query.bind(pool)} as pg.PoolClient
    {
      const {rows}=await db.query(`SELECT h.request_id,h.workspace_pin,n.state FROM session_handoffs h
        LEFT JOIN pilot_review_notes n USING(user_id,request_id)
        WHERE h.user_id=$1 AND h.runtime_binding IS NOT NULL
          AND h.record->>'phase'='accepted' ORDER BY h.seq DESC LIMIT 8`,[user])
      const links=[]
      for(const {request_id,workspace_pin:pin,state} of rows){
        const auth=await ports.authorize(db,user,request_id)
        if(!auth)continue
        const r=auth.record
        if(!pin){
          if(![r.source,r.target].every(p=>allowed(user,'board.read',p.daemon_id,p===r.source?'terminal':'daemon')))continue
          try{
            const data=await ports.files?.(db,user,r)
            const info=data?projectReviewFiles(auth,data,data.received_sha256):null
            const latest=await ports.authorize(db,user,request_id)
            if(!latest||!isDeepStrictEqual(latest,auth))continue
            links.push({userId:user,request_id,source:r.source,target:r.target,mode:r.mode,phase:r.phase,create_id:r.create_request_id,
              revision,review_scope:data?'files':'material_only',file_status:info?.status,
              native_received:data?info?.receipt==='native_echo':!!r.received_turn_id&&(r.evidence==='native_ack'||r.evidence==='native_echo'),
              opinion:state==='confirmed'||state==='human_review'?state:undefined})
          }catch{continue}
          continue
        }
        if(pin.revision!==revision||![r.source,r.target].every(p=>allowed(user,'board.read',p.daemon_id,'daemon'))||
          !allowed(user,'workspace.read',r.source.daemon_id,'daemon')||!allowed(user,'verify.read',r.source.daemon_id,'daemon'))continue
        links.push({userId:user,request_id,source:r.source,target:r.target,mode:r.mode,phase:r.phase,create_id:r.create_request_id,
          snapshot_id:pin.snapshot_id,versions:pin.versions.map(({repository_id,branch,commit_sha}:Record<string,string>)=>
            ({repository_id,branch,commit_sha})),workspace_id:pin.workspace_id,revision:pin.revision,requirement_ref:pin.requirement_ref,
          native_received:!!r.received_turn_id && (r.evidence==='native_ack'||r.evidence==='native_echo'),
          opinion:state==='confirmed'||state==='human_review'?state:undefined})
      }
      return grant(user).revision===revision && grant(user).allow.includes('board.read') ? links : []
    }
  })
  app.post('/api/pilot/reviews/:request',{bodyLimit:4096},async(req,reply)=>{
    reply.header('Cache-Control','no-store')
    const user=await actor(req,pool)
    if(!user)return reply.code(401).send()
    const {request}=req.params as {request:string}
    const body=req.body as {row?:string;event_id?:string}
    const unavailable=()=>reply.code(404).send({error:'unavailable'})
    if(!grant(user).allow.includes('review') || typeof body?.row!=='string' ||
       (body.event_id!==undefined && typeof body.event_id!=='string'))return unavailable()
    try{
      if(process.env.POCKETCTL_PILOT_REMOTE_READ==='1'){
        if(!host?.remote||localPilot())return unavailable()
        return await remoteLookup(pool,host.remote,user,request,body.row,body.event_id)
      }
      if(!notes)return unavailable()
      return await scope.run({},()=>notes.lookup(user,request,body.row!,body.event_id))
    }
    catch{return unavailable()}
  })
}
