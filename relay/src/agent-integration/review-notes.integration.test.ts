import { test,expect } from 'vitest'
import { randomUUID,createHash } from 'node:crypto'
import pg from 'pg'
import { pinReviewWorkspace, type ReviewWorkspaceReader } from './review-workspace.js'
import { initDB } from '../db.js'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { ReviewNotes, reviewAllowed, reviewNoteSchema } from './review-notes.js'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')('accepted preview, ambiguous result, unique source note and explicit confirmation',async()=>{
  const pool=new pg.Pool({connectionString:url})
  try {
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    await pool.query(reviewNoteSchema)
    const request=randomUUID()
    const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[request+'@example.test'])).rows[0].id
    const source={row:'41',daemon_id:'h',session_id:'s',revision:'1'}
    const target={...source,row:'42',session_id:'t'}
    const record={source,target,request_id:request,operation:'deliver',mode:'review',phase:'accepted',evidence:'native_echo',
      confirmed_at:new Date().toISOString(),preview_sha256:createHash('sha256').update('edited').digest('hex'),
      refs:[{section:'goal',origin:'event',event_id:'9007199254741011'}]}
    const grant={userId:user,record,primary:'codex',reviewer:'claude',readOnly:true,grant:'g',version:'v'}
    const echo={...target,turn_id:'T4',msg_id:request,text:'original'}
    const answer={target_row:'42',turn_id:'T4',reviewer:'claude',event_id:'100',highImpact:false,text:'check again',outcome:'completed' as const}
    let ready=false
    const open=(workspace?:ReviewWorkspaceReader)=>new ReviewNotes(pool,{workspace,authorize:async()=>grant,echo:async()=>echo,result:async()=>ready?answer:null})
    expect(reviewAllowed({...record,refs:[{origin:'manual',section:'goal',material_id:'m'}]})).toBe(false)
    await expect(open().lookup(user,request,'41')).rejects.toThrow('unconfirmed')
    echo.text='edited'
    expect((await open().lookup(user,request,'41')).state).toBe('result_unknown')
    ready=true
    const results=await Promise.all([open().lookup(user,request,'41'),open().lookup(user,request,'41')])
    expect(results[0].note?.text).toBe('check again')
    expect((await pool.query('SELECT * FROM pilot_review_notes WHERE user_id=$1',[user])).rowCount).toBe(1)
    await expect(open().lookup(user,request,'41','wrong')).rejects.toThrow('stale')
    expect(results[0].note?.workspace?.basis).toBe('material_only')
    const snapshot={...source,workspace_id:'local',requirement_ref:'R',environment:'test',snapshot_id:'s1',
      checked_at:new Date().toISOString(),versions:['api','web'].map(repository_id=>({
        repository_id,origin:'https://example.invalid/'+repository_id,branch:'main',expected_branch:'main',
        state:'ready',source:'host_git',worktree:'clean',commit_sha:'a'.repeat(40)}))}
    const pin=pinReviewWorkspace(user,record,snapshot)!
    const data={pin,snapshot,checks:[]}
    let reads=0
    await expect(open(async()=>++reads===1?data:null).lookup(user,request,'41','100')).rejects.toThrow('denied')
    const row=await pool.query('SELECT state,confirmed_at FROM pilot_review_notes WHERE user_id=$1',[user])
    expect(row.rows).toEqual([{state:'human_review',confirmed_at:null}])
    const confirmed=await open(async()=>data).lookup(user,request,'41','100')
    expect(confirmed.state).toBe('confirmed')
    expect(confirmed.note?.workspace?.basis).toBe('current')
    snapshot.versions[1].commit_sha='b'.repeat(40)
    const historical=await open(async()=>data).lookup(user,request,'41')
    expect(historical.state).toBe('confirmed')
    expect(historical.note?.workspace?.basis).toBe('stale')

    answer.text='changed'
    await expect(open().lookup(user,request,'41')).rejects.toThrow('reconcile')
    grant.readOnly=false
    await expect(open().lookup(user,request,'41')).rejects.toThrow('denied')
  } finally {await pool.end()}
},60000)
