import {beforeAll,afterAll,expect,test,vi} from 'vitest'
import pg from 'pg'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {initDB} from '../db.js'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {prepareReview,workspaceReader} from './workspace-review.js'
import {readReviewWorkspace} from '../agent-integration/review-workspace.js'
import {projectWorkspaceCheck} from '../agent-integration/workspace-check.js'
import {workspaceHost} from './workspace-host.js'

vi.mock('./workspace-host.js',()=>({workspaceHost:vi.fn()}))
vi.mock('./policy.js',()=>({allowed:()=>true,grant:()=>({revision:sample.snapshot.revision})}))
const path=new URL('../../../internal/workspacelite/testdata/round4.json',import.meta.url)
const sample=JSON.parse(readFileSync(path,'utf8'))
const snap=sample.snapshot,source={daemon_id:snap.daemon_id,session_id:snap.session_id,row:snap.row,revision:'original'}
const router={isTeamDaemonOnline:()=>true}
const url=process.env.TEST_DATABASE_URL
const enabled=url&&process.env.RUN_POSTGRES_INTEGRATION==='1'
let db:pg.Pool,user:number
beforeAll(async()=>{
 if(!enabled)return
 db=new pg.Pool({connectionString:url,max:1})
 await assertDurableIngressTestDatabase(db,url!)
 await initDB(db)
 user=(await db.query("INSERT INTO users(email,password_hash) VALUES($1,'') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id
})
afterAll(async()=>{await db?.end();vi.unstubAllEnvs()})
test('C3 platform failure is separate from tool success and never accepted',()=>{
 expect(snap.row).toBe('4')
 expect(projectWorkspaceCheck({userId:1,daemonId:source.daemon_id,sessionId:source.session_id,row:source.row},sample.result.call.request_id,sample,'en'))
   .toMatchObject({status:'failed',tool_result:'passed',trustedPassed:false})
})
test.skipIf(!enabled)('pin once before dispatch, never backfill missing records and re-evaluate both versions',async()=>{
 const {mkdtempSync,writeFileSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const file=mkdtempSync(tmpdir()+'/enroll-')+'/workspace.json'
 writeFileSync(file,JSON.stringify({User:String(user),Binding:snap}))
 vi.stubEnv('POCKETCTL_PILOT_WORKSPACE',file)
 const request=randomUUID(),record={request_id:request,source,target:{...source,row:'7',session_id:'r'},operation:'deliver',
   mode:'review',phase:'waiting',preview_sha256:'1'.repeat(64),refs:[]}
 await db.query('INSERT INTO session_handoffs(user_id,request_id,source_row,record) VALUES ($1,$2,$3,$4)',[user,request,source.row,record])
 const client=await db.connect()
 try{
   expect(await readReviewWorkspace(client,user,record,workspaceReader(router))).toMatchObject({basis:'material_only'})
 }finally{client.release()}
 vi.mocked(workspaceHost).mockResolvedValue(snap)
 const pin=()=>prepareReview(db,router,user,request,source.session_id)
 await expect(prepareReview(db,router,user+1,request,source.session_id)).rejects.toThrow()
 const results=await Promise.allSettled([pin(),pin()])
 expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1)
 const original=(await db.query('SELECT workspace_pin FROM session_handoffs WHERE request_id=$1',[request])).rows[0].workspace_pin
 expect(original.snapshot_id).toBe(snap.snapshot_id)
 await expect(pin()).rejects.toThrow()
 const c=await db.connect()
 try{
   const read=()=>readReviewWorkspace(c,user,record,workspaceReader(router))
   for(const [index,patch] of [[0,{commit_sha:'5'.repeat(40)}],[1,{commit_sha:'8'.repeat(40)}],[0,{branch:'other'}],
     [1,{worktree:'dirty'}],[1,{directory_id:'replacement'}]] as const){
     const changed=structuredClone(snap)
     Object.assign(changed.versions[index],patch)
     vi.mocked(workspaceHost).mockResolvedValue({snapshot:changed,results:[],partial:true,truncated:false})
     expect(await read()).toMatchObject({basis:'stale',trustedPassed:false})
   }
   vi.mocked(workspaceHost).mockResolvedValue({snapshot:snap,results:[],partial:true,truncated:false})
   expect(await read()).toMatchObject({basis:'current',trustedPassed:false})
   await expect(readReviewWorkspace(c,user,{...record,target:source},workspaceReader(router))).rejects.toThrow()
   vi.mocked(workspaceHost).mockResolvedValue(undefined)
   await expect(read()).rejects.toThrow()
   expect((await c.query('SELECT workspace_pin FROM session_handoffs WHERE request_id=$1',[request])).rows[0].workspace_pin).toEqual(original)
 }finally{c.release()}
})

test('bound host batches fail closed on duplicate requests, substituted scope and ambiguous latest receipts',async()=>{
 const {hostObservations}=await import('./workspace-review.js')
 const first=structuredClone(sample.result),second=structuredClone(first)
 second.call.repository_id=snap.versions.find((v:{repository_id:string})=>v.repository_id!==first.call.repository_id).repository_id
 const observe=(results:unknown[],truncated=false)=>{
   vi.mocked(workspaceHost).mockResolvedValueOnce({snapshot:snap,results,partial:false,truncated})
   return hostObservations(db,router,1,snap.session_id)
 }
 await expect(observe([first])).resolves.toMatchObject({partial:true})
 await expect(observe([first,second])).rejects.toThrow()
 second.call.request_id=randomUUID()
 await expect(observe([first,second])).rejects.toThrow()
 second.proof.call_id=randomUUID()
 await expect(observe([second,first],true)).resolves.toMatchObject({partial:true,truncated:true})
 await expect(observe([second,first])).resolves.toMatchObject({partial:false})
 second.call.session_id='other'
 await expect(observe([second])).rejects.toThrow()
})
