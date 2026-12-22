import {afterAll,beforeAll,describe,expect,it} from 'vitest'
import Fastify from 'fastify'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {daemonUpdateSchema} from '../daemon-update/schema.js'
import {applyReceipt, latestJob, recoveryReport} from '../daemon-update/jobs.js'
import {registerDaemonUpdateRoutes} from '../daemon-update/routes.js'

it('limits the recovery summary to safe IDs, reasons and consistent counts',()=>{
  const data={total:13,restored:12,server_changed:false,pending:[{id:'abcd1234',reason:'timeout',secret:'drop'}]}
  expect(recoveryReport(data)?.pending).toEqual([{id:'abcd1234',reason:'timeout'}])
  expect(recoveryReport({...data,restored:13})).toBeNull()
  expect(recoveryReport({...data,pending:[{id:'/tmp/path',reason:'missing'}]})).toBeNull()
  expect(recoveryReport({...data,pending:[{id:'',reason:'arbitrary error text'}]})).toBeNull()
  expect(recoveryReport({...data,total:-1})).toBeNull()
})

const url=process.env.DAEMON_UPDATE_TEST_DATABASE_URL
describe.skipIf(!url)('remote daemon update API on PostgreSQL',()=>{
  const schema='update_test_'+randomUUID().replaceAll('-','')
  const pool=new pg.Pool({connectionString:url,options:'-c search_path='+schema,max:8})
  const role=schema+'_runtime'
  const host='/api/daemons/mac/update'
  const instance=randomUUID()
  const candidate = {version:'v1.0.1',instance:randomUUID(),registration:'connection'}
  const restored = {...candidate,version:'v1.0.0'}
  let online=true
  const app=Fastify()
  beforeAll(async()=>{
    await pool.query('CREATE SCHEMA '+schema)
    await pool.query(`CREATE TABLE daemons(daemon_id text UNIQUE,user_id int,registration_id text DEFAULT 'connection',status text DEFAULT 'online');
      INSERT INTO daemons(daemon_id,user_id) VALUES ('mac',1),('linux',1)`)
    await pool.query('CREATE ROLE '+role+' NOLOGIN')
    await pool.query('GRANT USAGE ON SCHEMA '+schema+' TO '+role)
    await pool.query('GRANT SELECT,INSERT,UPDATE ON daemons TO '+role)
    await pool.query(daemonUpdateSchema)
    await pool.query('ALTER TABLE daemon_update_jobs DROP COLUMN recovery')
    await pool.query(daemonUpdateSchema) // upgrade an existing installation
    registerDaemonUpdateRoutes(app,{pool,auth: async t=> t==='owner'?{userId:1}:t==='other'?{userId:2}:null,
      live:()=>online?{version:'v1.0.0',supported:true,instance}:undefined,
      latest:async()=>'v1.0.1',dispatch:()=>{}})
  })
  afterAll(async()=>{await app.close();await pool.query('DROP SCHEMA '+schema+' CASCADE');await pool.query('DROP ROLE '+role);await pool.end()})
  const post=(key:string,target='v1.0.1',token='owner')=>app.inject({method:'POST',url:host,headers:{authorization:'Bearer '+token},
    payload:{request_id:key,target_version:target}})
  it('keeps an unhealthy rollback open until the original version proves recovery',async()=>{
    const id=randomUUID()
    await pool.query(`INSERT INTO daemon_update_jobs(id,daemon_id,user_id,source_instance,source_version,target_version,phase)
      VALUES ($1,'linux',1,$2,'v1.0.0','v1.0.1','rolling_back')`,[id,instance])
    const frame={request_id:id,target_version:'v1.0.1'}
    const recovery={restored:12,total:13,pending:[{id:'abcd1234',reason:'timeout'}],server_changed:false}
    const read=()=>latestJob(pool,'linux',1)
    await applyReceipt(pool,'linux',1,restored,{...frame,phase:'needs_attention',detail:'restored_service_unhealthy',recovery:{...recovery,path:'private'}})
    expect((await read()).recovery).toEqual(recovery)
    const terminal={...frame,phase:'rolled_back'}
    await applyReceipt(pool,'linux',1,restored,terminal)
    await applyReceipt(pool,'linux',1,candidate,terminal,true)
    await applyReceipt(pool,'linux',1,{...restored,instance},terminal,true)
    await applyReceipt(pool,'linux',1,{...restored,registration:'stale'},terminal,true)
    expect(await read()).toMatchObject({phase:'needs_attention',finished:false})
    await applyReceipt(pool,'linux',1,restored,terminal,true)
    expect(await read()).toMatchObject({phase:'rolled_back',finished:true,recovery:null})
  })
  it('grants the existing Relay role only the required job and receipt operations',async()=>{
    const access=await pool.query(`SELECT has_table_privilege($1,'daemon_update_jobs','INSERT') AS create_job,
      has_table_privilege($1,'daemon_update_jobs','UPDATE') AS update_job,
      has_table_privilege($1,'daemon_update_requests','INSERT') AS receipt,
      has_table_privilege($1,'daemon_update_requests','UPDATE') AS rewrite_receipt`,[role])
    expect(access.rows[0]).toEqual({create_job:true,update_job:true,receipt:true,rewrite_receipt:false})
  })
  it('coalesces simultaneous independent keys, replays after rollback and accepts explicit retry',async()=>{
    expect((await post(randomUUID(),'v9.9.9')).statusCode).toBe(409)
    const keys=Array.from({length:12},()=>randomUUID())
    const replies=await Promise.all(keys.map(key=>post(key)))
    expect(replies.map(r=>r.statusCode)).toEqual(keys.map(()=>200))
    const ids=new Set(replies.map(r=>r.json().job.id))
    expect(ids.size).toBe(1)
    const id=replies[0].json().job.id
    expect(await latestJob(pool,'mac',1,true,'superseded')).toBeNull()
    expect((await latestJob(pool,'mac',1,true,'connection'))?.id).toBe(id)
    expect((await post(keys[0],'v1.0.2')).statusCode).toBe(409)
    expect((await post(randomUUID(),'v1.0.2')).statusCode).toBe(409)
    expect((await post(keys[0],'v1.0.1','other')).statusCode).toBe(404)
    online=false
    expect((await post(keys[2])).json().job.id).toBe(id)
    expect((await app.inject({url:host,headers:{authorization:'Bearer owner'}})).json()).toMatchObject({online:false,job:{id}})
    const frame={request_id:id,target_version:'v1.0.1'}
    await applyReceipt(pool,'mac',1,candidate,{...frame,phase:'preparing'})
    await applyReceipt(pool,'mac',1,candidate,{...frame,phase:'awaiting_authorization'})
    expect((await latestJob(pool,'mac',1)).phase).toBe('awaiting_authorization')
    await applyReceipt(pool,'mac',2,candidate,{...frame,phase:'failed'})
    await applyReceipt(pool,'mac',1,candidate,{...frame,phase:'verifying'})
    await applyReceipt(pool,'mac',1,candidate,{...frame,phase:'preparing'})
    await applyReceipt(pool,'mac',1,candidate,{...frame,phase:'failed'})
    await applyReceipt(pool,'mac',1,restored,{...frame,phase:'succeeded'})
    expect((await latestJob(pool,'mac',1)).phase).toBe('verifying')
    await applyReceipt(pool,'mac',1,restored,{...frame,phase:'restored'})
    await applyReceipt(pool,'mac',1,{...restored,instance},{...frame,phase:'rolled_back'})
    await applyReceipt(pool,'mac',1,{...restored,registration:'old-socket'},{...frame,phase:'rolled_back'})
    expect((await latestJob(pool,'mac',1)).phase).toBe('restored')
    await applyReceipt(pool,'mac',1,restored,{...frame,phase:'rolled_back'})
    await applyReceipt(pool,'mac',1,restored,{...frame,phase:'failed'})
    expect((await post(keys[1])).json().job).toMatchObject({id,finished:true,phase:'rolled_back'})
    online=true
    expect((await post(randomUUID())).json().job.id).not.toBe(id)
  })
})
