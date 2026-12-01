import pg from 'pg'
import {randomUUID} from 'node:crypto'
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest'
import {humanTeamFixture,teamV2DatabaseEnabled,teamV2Pool} from './fixtures/team-v2.js'
import {TeamSessionService} from '../team/session-service.js'
import {TeamContextService} from '../team/context-service.js'
import {TeamAssignmentMaterialError,TeamMemoryContextBridge} from '../team/memory-context-bridge.js'

;(teamV2DatabaseEnabled?describe:describe.skip)('group confirmation and material verification share the same draft revision',()=>{
  let pool:pg.Pool
  beforeAll(async()=>{pool=await teamV2Pool()},30_000)
  afterAll(async()=>{await pool?.end()})
  it('releases the draft after verification fails, rejects a stale concurrent confirm, and replays the committed confirmation without rechecking',async()=>{
    const f=await humanTeamFixture(pool)
    const [actor,executor,reviewer]=f.users
    const daemon=randomUUID(),offer=randomUUID(),queued:string[]=[]
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id,agents,collaboration_capabilities) VALUES($1,'qa','online',$2,'[{\"type\":\"codex\",\"manageable\":true}]','[\"team_collaboration_dispatch_v1\",\"team_collaboration_context_v1\",\"team_task_delivery_v1\",\"team_codex_context_idle_v1\"]')",[daemon,executor])
    await pool.query("INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES($1,$2,$3,$4,'codex')",[offer,f.teamId,executor,daemon])
    const bridge=new TeamMemoryContextBridge(pool,{mint:async()=>{throw Error('unused')}},{enabled:true})
    const ref={source_kind:'memory_claim' as const,source_id:randomUUID(),source_version:randomUUID(),installation_id:randomUUID(),owner_scope_id:randomUUID()}
    vi.spyOn(bridge,'validateSnapshot').mockResolvedValue({schema_version:1,installation_id:ref.installation_id,owner_scope_id:ref.owner_scope_id,references:[ref]})
    const service=new TeamSessionService(pool,{dispatch:ids=>queued.push(...ids)},undefined,bridge,()=>true)
    await service.changeBinding({sessionId:f.session.id,actorUserId:executor,offerId:offer,active:true,expectedRevision:f.session.revision,requestId:randomUUID()})
    await new TeamContextService(pool,{},bridge).create({sessionId:f.session.id,actorUserId:actor,expectedRevision:0,requestId:randomUUID(),goal:'Selected shared material',consensus:[],openQuestions:[],references:[ref]})
    const source=await f.send('Material selection')
    const group=service.assignments
    const open=await group.mutate(f.session.id,actor,'open','',{request_id:randomUUID(),source_event_id:source.event.id})
    const edit=(revision:number)=>group.mutate(f.session.id,actor,'edit',open.assignment_id,{request_id:randomUUID(),expected_revision:revision,context_version:1,mode:'independent',proposal:'Check source',reference_event_ids:[],items:[{item_id:'review',instruction:'Check source',offer_id:offer,acceptance:'Human review',reviewer_user_id:reviewer,required_checks:[],depends_on:[]}]})
    const saved=await edit(open.revision)
    const confirm=(request:string,revision:number)=>group.mutate(f.session.id,actor,'confirm',open.assignment_id,{request_id:request,expected_revision:revision})
    const counts=async()=> (await pool.query('SELECT (SELECT COUNT(*)::int FROM team_tasks WHERE team_id=$1) tasks,(SELECT COUNT(*)::int FROM collaboration_calls WHERE team_session_id=$2) calls',[f.teamId,f.session.id])).rows[0]
    let entered!:()=>void,release!:()=>void
    const validating=new Promise<void>(resolve=>{entered=resolve}),unblock=new Promise<void>(resolve=>{release=resolve})
    const validator=vi.spyOn(bridge,'validateAssignment').mockImplementationOnce(async(_db,input)=>{
      entered();await unblock
      throw new TeamAssignmentMaterialError('verification_unavailable',input.items,input.references,input.references)
    }).mockResolvedValue(undefined)
    const failed=expect(confirm(randomUUID(),saved.revision)).rejects.toMatchObject({code:'assignment_material_unavailable',reason:'verification_unavailable'})
    await validating
    const editing=edit(saved.revision)
    try{expect(await counts()).toEqual({tasks:0,calls:0})}finally{release()}
    await failed
    const updated=await editing
    expect(updated.confirmed_by).toBeNull()
    expect(await counts()).toEqual({tasks:0,calls:0})
    await expect(confirm(randomUUID(),saved.revision)).rejects.toMatchObject({code:'revision_conflict'})
    expect(validator).toHaveBeenCalledTimes(1)
    const request=randomUUID()
    const confirmed=await confirm(request,updated.revision)
    expect(confirmed.confirmed_by).toBe(actor)
    validator.mockRejectedValue(new Error('source unavailable after commit'))
    expect((await confirm(request,updated.revision)).confirmed_by).toBe(actor)
    expect(validator).toHaveBeenCalledTimes(2)
    expect(await counts()).toEqual({tasks:1,calls:1})
    expect(queued).toHaveLength(1)
  })
})
