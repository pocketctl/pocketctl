import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import type { Identity, Notice, Receipt, Scope, Target } from './im.js'
import { IMRepository, digest } from './im-repository.js'

export interface IMPorts {
  enabled(user:number):Promise<boolean>
  exchange(code:string,state:string,user:number):Promise<Identity|null>
  grant(db:pg.PoolClient,scope:Scope):Promise<string|null>
  latest(db:pg.PoolClient,scope:Scope,item:string):Promise<Target|null>
  receive(message:Notice,key:string):Promise<Receipt>
}
const fields=(s:Scope)=>[s.userId,s.daemonId,s.sessionId,s.row]
const identity=(t:Target)=>[...fields(t),t.itemId,t.turn_id,t.event_id,t.request_id,t.revision,t.state]
const where='tenant=$1 AND user_id=$2 AND daemon_id=$3 AND session_id=$4 AND session_row=$5'

export class DurableIM {
  constructor(private repo:IMRepository,private ports:IMPorts) {}
  private get tenant(){return this.repo.tenant}

  async begin(user:number) {
    if (!await this.ports.enabled(user)) return null
    const state=randomUUID()
    await this.repo.transaction(user,async db=>{
      await db.query('DELETE FROM pilot_im_states WHERE tenant=$1 AND user_id=$2',[this.tenant,user])
      await db.query('INSERT INTO pilot_im_states(tenant,user_id,token_hash) VALUES($1,$2,$3)',[this.tenant,user,digest(state)])
    })
    return state
  }

  async bind(user:number,state:string,code:string) {
    if (!state || !code || !await this.ports.enabled(user)) return false
    return this.repo.transaction(user,async db=>{
      const used=await db.query(`DELETE FROM pilot_im_states WHERE tenant=$1 AND user_id=$2
        AND token_hash=$3 AND valid_until>clock_timestamp()`,[this.tenant,user,digest(state)])
      if (!used.rowCount) return false
      const proof=await this.ports.exchange(code,state,user).catch(()=>null)
      if (!proof?.openId.trim() || proof.tenant!==this.tenant || !await this.ports.enabled(user)) return false
      return !!(await db.query(`INSERT INTO pilot_im_bindings VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [this.tenant,user,proof.openId])).rowCount
    })
  }

  async unlink(user:number) {
    await this.repo.transaction(user,async db=>{
      const args=[this.tenant,user]
      await db.query('DELETE FROM pilot_im_states WHERE tenant=$1 AND user_id=$2',args)
      await db.query('DELETE FROM pilot_im_bindings WHERE tenant=$1 AND user_id=$2',args)
      await db.query('UPDATE pilot_im_delivery SET target=NULL,link_hash=NULL WHERE tenant=$1 AND user_id=$2',args)
    })
  }

  async subscribe(s:Scope) {
    return this.repo.transaction(s.userId,async db=>{
      if (!s.row || !s.sessionId || !s.daemonId || !await this.ports.enabled(s.userId)) return false
      const generation=await this.ports.grant(db,s)
      if (!generation) return false
      return !!(await db.query(`INSERT INTO pilot_im_scopes
        SELECT tenant,user_id,$3,$4,$5,$6,$7 FROM pilot_im_bindings WHERE tenant=$1 AND user_id=$2
        ON CONFLICT (tenant,user_id,daemon_id,session_id,session_row) DO UPDATE SET generation=excluded.generation,
          subscription=CASE WHEN pilot_im_scopes.generation=excluded.generation THEN pilot_im_scopes.subscription ELSE excluded.subscription END`,
        [this.tenant,...fields(s),generation,randomUUID()])).rowCount
    })
  }

  private async remove(db:pg.PoolClient,s:Scope) {
    const result=await db.query('DELETE FROM pilot_im_scopes WHERE '+where+' RETURNING subscription',[this.tenant,...fields(s)])
    if (!result.rowCount) return false
    await db.query('UPDATE pilot_im_delivery SET target=NULL,link_hash=NULL WHERE subscription=$1',[result.rows[0].subscription])
    return true
  }
  unsubscribe(s:Scope){return this.repo.transaction(s.userId,db=>this.remove(db,s))}

  private async current(db:pg.PoolClient,t:Target) {
    if (!await this.ports.enabled(t.userId)) return null
    const sub=(await db.query(`SELECT subscription,recipient,generation FROM pilot_im_scopes
      JOIN pilot_im_bindings USING(tenant,user_id) WHERE ${where} FOR SHARE`,[this.tenant,...fields(t)])).rows[0]
    if (!sub) return null
    if (await this.ports.grant(db,t)!==sub.generation) {
      await this.remove(db,t)
      return null
    }
    const live=await this.ports.latest(db,t,t.itemId)
    if (!live || digest(...identity(live))!==digest(...identity(t)) ||
        !(live.expiresAt===null || live.expiresAt>Date.now())) return null
    return {sub,live}
  }

  async notify(event:Target) {
    const {userId,daemonId,sessionId,row,itemId,turn_id,event_id,request_id,revision,state,expiresAt}=event
    const t={userId,daemonId,sessionId,row,itemId,turn_id,event_id,request_id,revision,state,expiresAt}
    const kind=state==='open'?'waiting':state==='result_unknown'?'check':
      state==='failed'||state==='completed'?state:null
    if (!kind || !turn_id || !event_id || !itemId || !Number.isSafeInteger(revision) || revision<1) return 'ignored'
    const token=randomUUID()
    const reserved=await this.repo.transaction(userId,async db=>{
      const current=await this.current(db,t)
      if (!current) return null
      const {recipient,subscription}=current.sub
      const key=digest('feishu',this.tenant,recipient,...identity(t))
      const inserted=await db.query(`INSERT INTO pilot_im_delivery(dedup,tenant,user_id,subscription,target,link_hash,state)
        VALUES($1,$2,$3,$4,$5,$6,'submitting') ON CONFLICT(dedup) DO NOTHING`,
        [key,this.tenant,userId,subscription,t,digest(token)])
      if (!inserted.rowCount) return {prior:(await db.query('SELECT state FROM pilot_im_delivery WHERE dedup=$1',[key])).rows[0].state}
      return {key,subscription}
    })
    if (!reserved) return 'ignored'
    if ('prior' in reserved) return reserved.prior
    // Durable reservation precedes the side effect. Crash or timeout never permits a second send.
    return this.repo.transaction(userId,async db=>{
      const current=await this.current(db,t)
      const key=reserved.key
      const locked=await db.query("SELECT state FROM pilot_im_delivery WHERE dedup=$1 FOR UPDATE",[key])
      if (locked.rows[0]?.state!=='submitting') return 'result_unknown'
      let result:Receipt='failed'
      if (current && current.sub.subscription===reserved.subscription) {
        try {
          const receipt=await this.ports.receive({recipient:current.sub.recipient,kind,href:'/app/im/return/'+token},key)
          result=receipt==='delivered'||receipt==='failed'?receipt:'result_unknown'
        } catch { result='result_unknown' }
      }
      await db.query('UPDATE pilot_im_delivery SET state=$2 WHERE dedup=$1',[key,result])
      return result
    })
  }

  async open(user:number|null,token:string) {
    if (!user || !token) return null
    return this.repo.transaction(user,async db=>{
      const link=(await db.query(`SELECT subscription,target FROM pilot_im_delivery
        WHERE tenant=$1 AND user_id=$2 AND link_hash=$3 AND valid_until>clock_timestamp() AND state<>'failed'`,
        [this.tenant,user,digest(token)])).rows[0]
      if (!link?.target) return null
      const current=await this.current(db,link.target)
      if (!current || current.sub.subscription!==link.subscription) return null
      const {daemonId,sessionId,itemId,revision,turn_id,event_id,request_id,state}=current.live
      return {daemonId,sessionId,itemId,revision,turn_id,event_id,request_id,state}
    })
  }
}
