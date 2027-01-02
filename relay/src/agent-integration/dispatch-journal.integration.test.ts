import pg from 'pg'
import {test,expect,vi} from 'vitest'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {allowed} from '../pilot/policy.js'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {initDB,upsertSession} from '../db.js'
import {handoffJournal} from '../session-handoff/journal.js'
import {dispatchSample} from './review-dispatch.fixture.js'
import {advanceReviewDispatch} from './dispatch-journal.js'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')(
  'two registrations and one claimed review permit at most one final authorization',async()=>{
  const pool=new pg.Pool({connectionString:url,max:4})
  try{
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    const journal=handoffJournal(pool)
    async function setup(){
      const {record,live,pin}=dispatchSample()
      const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
        [pin.request_id+'@example.test'])).rows[0].id
      pin.user=live.user=user
      for(const end of ['source','target'] as const){
        const p=pin[end]
        await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id,status) VALUES($1,$2,'local',$3,'online')",
          [p.daemon_id,user,p.connection])
        await upsertSession(pool,p.session_id,p.daemon_id,'codex','/sample','idle','local',
          end==='source'?'terminal':'daemon',undefined,user,undefined,'managed')
        p.row=live[end].row=record[end]!.row=(await pool.query('SELECT id::text FROM sessions WHERE session_id=$1',[p.session_id])).rows[0].id
      }
      if(record.refs[0].origin!=='event')throw Error('fixture')
      record.refs[0].event_id=(await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload,logical_source_session_id)
        VALUES($1,$2,'user_text',$3,$1) RETURNING id::text`,[pin.source.session_id,user,{text:live.body+'removed'}])).rows[0].id
      expect(await journal.claim(user,record)).toBe(true)
      const read=async()=> (await pool.query('SELECT record,runtime_binding FROM session_handoffs WHERE user_id=$1',[user])).rows[0]
      const issue=()=>advanceReviewDispatch(pool,'issue',pin,live,()=>true)
      const consume=(current=()=>true)=>advanceReviewDispatch(pool,'consume',pin,live,current)
      return {issue,consume,read,user,pin,live,record}
    }
    // Only the Relay policy changes between the signed frame and
    // the final host challenge. Host samples remain valid throughout.
    const scoped=await setup()
    const policy=join(mkdtempSync(join(tmpdir(),'review-scope-')),'grant')
    try{
      const {pin,user}=scoped
      const hosts=[pin.source.daemon_id,pin.target.daemon_id]
      writeFileSync(policy,JSON.stringify({[user]:{hosts,revision:pin.grant,expires:Date.now()+30000,
        sources:['terminal','daemon'],allow:['review','host.inspect','review.dispatch','handoff']}}),{mode:0o600})
      vi.stubEnv('POCKETCTL_PILOT_USERS',String(user)).stubEnv('POCKETCTL_PILOT_FILE',policy)
        .stubEnv('POCKETCTL_PILOT_REMOTE_READ','1').stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','1')
        .stubEnv('POCKETCTL_PILOT_LOCAL','0')
      const both=(cap:string)=>hosts.every((h,i)=>allowed(user,cap,h,i?'daemon':'terminal'))
      const current=()=>both('review.dispatch')&&both('handoff')
      expect(await advanceReviewDispatch(pool,'issue',pin,scoped.live,current)).toBe(true)
      vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','0')
      expect(both('review')).toBe(true)
      expect(both('host.inspect')).toBe(true)
      expect(both('review.prepare')).toBe(false)
      expect(await scoped.consume(current)).toBe(false)
      expect((await scoped.read()).runtime_binding.remoteDispatch.state).toBe('closed')
      vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','1')
      expect(await scoped.consume(current)).toBe(false)
    }finally{
      writeFileSync(policy,'{}')
      vi.unstubAllEnvs()
    }
    const first=await setup()
    expect(await first.consume()).toBe(false)
    expect((await Promise.all([first.issue(),first.issue()])).filter(Boolean)).toHaveLength(1)
    expect((await Promise.all([first.consume(),first.consume()])).filter(Boolean)).toHaveLength(1)
    // Lost response: a fresh reader cannot issue or consume again.
    expect(await first.consume()).toBe(false)
    expect(await first.issue()).toBe(false)
    const stored=await first.read()
    expect(stored.record.phase).toBe('waiting')
    expect(stored.runtime_binding.remoteDispatch.state).toBe('authorized')
    expect(JSON.stringify(stored)).not.toMatch(/删减|removed|\/sample/)
    await expect(journal.lookup(first.user,first.record)).rejects.toThrow('unconfirmed')
    for(const why of ['revoke','disconnect','reconnect','body','version','timeout','source_changed','old_ack']){
      const x=await setup()
      expect(await x.issue()).toBe(true)
      if(why==='disconnect')await pool.query("UPDATE daemons SET status='offline' WHERE daemon_id=$1",[x.pin.source.daemon_id])
      if(why==='reconnect')await pool.query("UPDATE daemons SET registration_id='new' WHERE daemon_id=$1",[x.pin.target.daemon_id])
      if(why==='body')x.live.body+='removed'
      if(why==='version')x.live.version='b'.repeat(64)
      if(why==='timeout')await journal.save(x.user,x.record,{...x.record,phase:'result_unknown'})
      if(why==='source_changed')await pool.query('UPDATE events SET payload=$1 WHERE session_id=$2',[{text:'changed'},x.pin.source.session_id])
      if(why==='old_ack')await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload)
        VALUES($1,$2,'user_message_receipt',$3)`,[x.pin.target.session_id,x.user,{request_id:x.pin.request_id,status:'accepted'}])
      let checks=0
      expect(await x.consume(()=>why!=='revoke'||++checks<2),why).toBe(false)
      expect((await x.read()).runtime_binding.remoteDispatch.state).toBe('closed')
      expect(await x.consume()).toBe(false)
    }
    expect((await pool.query("SELECT 1 FROM events WHERE session_id=$1",[first.pin.target.session_id])).rowCount).toBe(0)
  }finally{await pool.end()}
},60000)
