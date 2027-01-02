import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, test } from 'vitest'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { initDB } from '../db.js'
import { ReviewNotes, reviewNoteSchema, type Authorization, type ReviewPorts } from './review-notes.js'

const url = process.env.TEST_DATABASE_URL

// E owns the host observations and their comparison to sourceProof/targetProof.
// Test the service's response to that verdict at both transaction boundaries.
test.skipIf(!url || process.env.RUN_POSTGRES_INTEGRATION!=='1')(
  'both runtime grants must survive lookup, first acknowledgement and replay', async()=>{
    const pool = new pg.Pool({connectionString:url})
    try {
      await assertDurableIngressTestDatabase(pool,url!)
      await initDB(pool)
      await pool.query(reviewNoteSchema)
      const request='r4-d-'+randomUUID()
      const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
        [request+'@example.test'])).rows[0].id
      const source={row:'4',session_id:'sample-main',daemon_id:'r4-d',revision:'src'}
      const target={...source,row:'5',session_id:'review',revision:'dst'}
      const preview='Only this excerpt'
      const auth:Authorization={userId:user,primary:'runtime-A',reviewer:'runtime-B',readOnly:true,grant:'grant1',version:'v1',
        record:{source,target,request_id:request,operation:'deliver',mode:'review',phase:'accepted',
          confirmed_at:new Date().toISOString(),received_turn_id:'T',evidence:'native_echo',
          preview_sha256:createHash('sha256').update(preview).digest('hex'),
          refs:[{origin:'event',section:'goal',event_id:'23'}]}}
      const answer={outcome:'completed' as const,event_id:'9007199254740997',native_event_id:'native-key',
        reviewer:auth.reviewer,target_row:'5',turn_id:'T',highImpact:false,text:'Check the missing test',version:'item-1'}
      const ports:ReviewPorts={
        authorize:async()=>structuredClone(auth),
        echo:async()=>({...target,msg_id:request,turn_id:'T',text:preview}),
        result:async()=>({...answer}),
      }
      const open=(authorize=ports.authorize)=>new ReviewNotes(pool,{...ports,authorize})
      const stored=async()=> (await pool.query(`SELECT xmin::text AS tx,state,event_id,note_hash,confirmed_at
        FROM pilot_review_notes WHERE user_id=$1 AND request_id=$2`,[user,request])).rows
      const count=async()=> (await pool.query('SELECT count(*) FROM events WHERE user_id=$1',[user])).rows[0].count
      const before=await count()
      for (const phase of ['read','first','repeat']) {
        const rows=await stored()
        const event=phase==='read'?undefined:answer.event_id
        for (const deniedAt of [1,2]) {
          // Missing or revoked proof, wrong account, changed primary/reviewer,
          // or failing to resample after the result was read.
          for (const change of [null,{userId:user+1},{primary:''},{reviewer:''},{readOnly:false},
            {primary:auth.reviewer},{reviewer:auth.primary},{grant:''},{version:''}]) {
            let n=0
            const service=open(async()=>++n!==deniedAt ? structuredClone(auth) :
              change===null ? null : {...structuredClone(auth),...change})
            await expect(service.lookup(user,request,source.row,event)).rejects.toThrow('denied')
          }
        }
        for (const endpoint of ['source','target'] as const) {
          for (const field of ['row','session_id','daemon_id','revision'] as const) {
            let n=0
            const service=open(async()=>{
              const sample=structuredClone(auth)
              if (++n===2) sample.record[endpoint][field]='rebound'
              return sample
            })
            await expect(service.lookup(user,request,source.row,event)).rejects.toThrow('denied')
          }
        }
        if (phase!=='read') {
          for (const change of [{primary:'rebuilt-A'},{reviewer:'rebuilt-B'},{version:'v2'},{grant:'grant2'}]) {
            await expect(open(async()=>({...auth,...change})).lookup(user,request,source.row,event)).rejects.toThrow('changed')
          }
          for (const change of [{text:'different'},{native_event_id:'another'},{version:'item-2'},{event_id:'17'}]) {
            const service=new ReviewNotes(pool,{...ports,result:async()=>({...answer,...change})})
            await expect(service.lookup(user,request,source.row,event)).rejects.toThrow('reconcile')
          }
          await expect(open().lookup(user,request,source.row,'17')).rejects.toThrow('stale')
        }
        expect(await stored()).toEqual(rows)
        const result=await open().lookup(user,request,source.row,event)
        expect(result.state).toBe(phase==='read'?'human_review':'confirmed')
        const after=await stored()
        expect(after).toHaveLength(1)
        expect(after[0].event_id).toBe(answer.event_id)
        expect(!!after[0].confirmed_at).toBe(phase!=='read')
        if (phase==='repeat') expect(after).toEqual(rows)
      }
      expect(await count()).toBe(before)
    } finally { await pool.end() }
  },60000)
