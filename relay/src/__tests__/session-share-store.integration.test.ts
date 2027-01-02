import { vi, afterAll, beforeAll, expect, test } from 'vitest'
import { Pool } from 'pg'
import { createHash, randomUUID } from 'node:crypto'
import { projectSelection } from '../session-share/selection.js'
import { initSessionShareSchema, postgresShareStore, ShareConflict, ShareLimit } from '../session-share/store.js'
// Dedicated disposable database only. Never point this at a business database.
const connectionString=process.env.SHARE_TEST_DATABASE_URL
const pool=connectionString ? new Pool({connectionString}) : undefined
const store=pool ? postgresShareStore(pool) : undefined
beforeAll(async()=>{
  if(!pool)return
  vi.stubEnv('JWT_SECRET','local-share-test-key')
  const info=await pool.query('SELECT current_database() AS name')
  if(info.rows[0].name!=='share_verification')throw new Error('requires disposable share_verification database')
  await pool.query('DROP TABLE IF EXISTS session_share_links,sessions,users CASCADE')
  await pool.query(`
    DROP TABLE IF EXISTS daemons;
    CREATE TABLE users(id INT PRIMARY KEY);
    CREATE TABLE daemons(daemon_id TEXT PRIMARY KEY,user_id INT REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE sessions(
      daemon_id TEXT, session_id VARCHAR(64) PRIMARY KEY, user_id INT REFERENCES users(id),
      title TEXT, content_state TEXT DEFAULT 'hot', archived_at TIMESTAMPTZ, archive_reason TEXT
    );
    INSERT INTO users VALUES(7),(8);
    INSERT INTO daemons VALUES('d7',7),('d8',8);
    INSERT INTO sessions(daemon_id,session_id,user_id,title)
    VALUES('d7','s1',7,'First'),('d7','s2',7,'Second'),('d8','other',8,'Other');
  `)
  // Upgrade the original fixed-duration schema with an active legacy link.
  await pool.query(`CREATE TABLE session_share_links (
    id UUID PRIMARY KEY,user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id VARCHAR(64) NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    request_id UUID NOT NULL,created_at TIMESTAMPTZ NOT NULL,expires_at TIMESTAMPTZ NOT NULL,revoked_at TIMESTAMPTZ,
    UNIQUE(user_id,request_id),CHECK(expires_at = created_at + INTERVAL '15 minutes'))`)
  await pool.query(`INSERT INTO session_share_links VALUES ($1,7,'s1',$2,now(),now()+interval '15 minutes',NULL)`,[randomUUID(),randomUUID()])
  await initSessionShareSchema(pool)
  await initSessionShareSchema(pool)
  const [legacy] = await store!.list(7,'s1')
  expect(legacy.access).toBeNull()
  expect(legacy.title).toBe('First')
  expect(+legacy.expires_at-+legacy.created_at).toBe(900000)
  await store!.revoke(7,legacy.id)
})
afterAll(async()=>{await pool?.end()})
async function shareFixture() {
  const db=pool!
  const {default: Fastify}=await import('fastify')
  const {registerSessionShareRoutes}=await import('../session-share-routes.js')
  const app=Fastify()
  registerSessionShareRoutes(app,{pool:db,publicIssuer:'https://example.test',
    verifyAccessToken:async token=>({userId:Number(token),email:'',jti:'',machine_id:''}),
    browserUser:async cookie=>cookie==='account=owner'?7:8,
    isSessionOwnedByUser:async(_,owner,id)=>owner===7&&id==='s1'})
  const send=(action:string,payload:Record<string,unknown>={})=>app.inject({method:'POST',url:'/api/sessions/s1/share-'+action,headers:{authorization:'Bearer 7'},payload})
  await db.query(`
      DROP TABLE IF EXISTS events;
      CREATE TABLE events(id bigint PRIMARY KEY,session_id text DEFAULT 's1',logical_source_session_id text DEFAULT 's1',
        user_id int DEFAULT 7,owner_retired boolean DEFAULT false,body_header jsonb DEFAULT '{}',created_at timestamptz DEFAULT now(),
        event_type text,payload jsonb,body_storage text DEFAULT 'hot',body_manifest_id text,body_chunk_ordinal int,
        body_owner_user_id int,body_activity_epoch int,body_session_id text);
      CREATE OR REPLACE FUNCTION public.native_session_authority(text,int,text) RETURNS jsonb LANGUAGE SQL AS
        $$ SELECT jsonb_build_object('state','current','sessionId',$1) $$;
      INSERT INTO events(id,event_type,payload)
      SELECT 9007199254740992::bigint+n*10+i,t,jsonb_build_object('turn_id',n::text,'text',t||' #'||n||' x@example.com',
        'turn_status',CASE WHEN n>100 THEN 'running' ELSE 'completed' END)
      FROM generate_series(1,101) n CROSS JOIN unnest(ARRAY['user_text','agent_text','turn_status']) WITH ORDINALITY AS e(t,i);
    `)
  return {app,db,send}
}

test.skipIf(!connectionString)('a 5149-event turn uses a compact index, lazy redacted pages and checked detail cursors',async()=>{
  const {app,db,send}=await shareFixture()
  try {
    // Same shape as the incident: one completed turn, 5,149 rows and
    // >8 MiB of mostly invisible envelopes. Split a credential across IO batches.
    await db.query(`
      INSERT INTO events(id,event_type,payload)
      SELECT n, CASE WHEN n=1 THEN 'user_text' WHEN n=5149 THEN 'turn_status'
        WHEN n<=4950 THEN 'agent_text' ELSE 'tool_result' END,
        jsonb_build_object('turn_id','giant','turn_status','completed','noise',repeat('z',1900)) ||
        CASE WHEN n=1 THEN '{"text":"giant question"}'::jsonb
          WHEN n<=4950 THEN jsonb_build_object('stream_id','one','chunk_seq',n-2,'byte_offset',(n-2)*5,
            'text',CASE n WHEN 257 THEN 'sk-12' WHEN 258 THEN '34567' ELSE ' abc ' END,'final',n=4950)
          ELSE jsonb_build_object('call_id',n::text,'output','output-'||n) END
      FROM generate_series(1,5149) n
    `)
    const spy=vi.spyOn(db,'query')
    const directory=await send('turns',{mode:'index'})
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    expect(directory.statusCode).toBe(200)
    expect(directory.json().refs).toHaveLength(101)
    expect(directory.body).not.toMatch(/giant question|output-|sk-12/)
    const giant=directory.json().refs[0]
    const preview=await send('turns',{mode:'preview',refs:[giant]})
    expect(preview.json().turns[0].question).toBe('giant question')
    expect(preview.body).not.toMatch(/output-|sk-12/)
    expect((await send('turns',{mode:'preview',refs:directory.json().refs.slice(0,21)})).statusCode).toBe(400)
    const legacyPage=await send('turns')
    expect(legacyPage.statusCode).toBe(200)
    expect(legacyPage.json().turns[0].question).toBe('giant question')
    const detail=await send('turns',{mode:'detail',refs:[giant]})
    expect(detail.json().turns[0].answer).toBe('')
    const token=detail.json().next
    expect(token).toBeTruthy()
    const switched=await send('turns',{mode:'review',refs:[giant],cursor:token})
    expect(switched.statusCode).toBe(400)
    const reverse={version:giant.version,id:giant.id}
    const second=await send('turns',{mode:'detail',refs:[reverse],cursor:token})
    expect(second.json().turns[0].answer).toContain('sk-1234567')
    expect(second.json().turns[0].masked.answer).toContain('[密钥已隐藏]')
    const review=await send('turns',{mode:'review',refs:[giant]})
    const reviewNext=await send('turns',{mode:'review',refs:[giant],cursor:review.json().next})
    expect(reviewNext.json().turns[0]).toMatchObject({answer:'',tools:[],matches:[{original:'sk-1234567'}]})
    const search=await send('turns',{mode:'search',refs:[giant],query:'GIANT QUESTION'})
    expect(search.json().turns[0].found).toBe(true)
    expect(search.body).not.toContain('giant question')
    const published=await send('options',{request_id:randomUUID(),title:'Paged',access:'public',redact:true,
      ttl_seconds:900,turns:[giant]})
    expect(published.statusCode).toBe(200)
    const giantPath=new URL(published.json().url).pathname
    const reads=vi.spyOn(db,'query')
    const giantFirst=await app.inject(giantPath)
    const bodyReads=reads.mock.calls.filter(c=>String(c[0]).includes('e.event_type,e.payload,e.created_at'))
    expect(bodyReads).toHaveLength(1)
    expect(bodyReads[0][1]).toEqual(['s1',['1']])
    reads.mockRestore()
    expect(giantFirst.statusCode).toBe(200)
    expect(giantFirst.body).toContain('giant question')
    expect(giantFirst.body).not.toMatch(/output-5148|sk-12|34567/)
    let fragment=giantFirst.body, pages=1
    while(/data-next="[^"]+"/.test(fragment)) {
      const token=fragment.match(/data-next="([^"]+)"/)![1]
      const more=await app.inject(giantPath+'?page='+token)
      expect(more.statusCode).toBe(200)
      fragment=more.json().html
      expect(fragment).not.toMatch(/sk-12|34567|output-|data-detail=/)
      if (++pages===2) expect(fragment).toContain('密钥已隐藏')
      expect(pages).toBeLessThan(20)
    }
    expect(pages).toBeGreaterThan(2)
    const lastCursor=fragment.match(/data-cursor="([^"]+)"/)![1]
    expect((await app.inject(giantPath+'?page='+lastCursor+'&detail=item-5148')).statusCode).toBe(404)
    await db.query(`UPDATE events SET payload=payload||'{"output":"unexpected edit"}' WHERE id=5148`)
    expect((await app.inject(giantPath+'?page='+lastCursor)).statusCode).toBe(404)
    await db.query('DELETE FROM events WHERE id<=5149')
    expect((await app.inject(giantPath)).statusCode).toBe(404)
  } finally {
    await app.close()
    await db.query('DELETE FROM session_share_links')
  }
},60000)

test.skipIf(!connectionString)('configured public share crosses tool-only and metadata-only blocks without losing a turn',async()=>{
  const {app,db,send}=await shareFixture()
  try {
    // Isolate each of the six hidden blocks by byte size. One has no projected items.
    await db.query(`
      INSERT INTO events(id,event_type,payload)
      SELECT n, CASE WHEN n=1 THEN 'user_text' WHEN n IN (4,8) THEN 'agent_text'
        WHEN n=9 THEN 'turn_status' ELSE 'tool_result' END,
        jsonb_build_object('turn_id','sparse','turn_status','completed','noise',repeat('z',70000)) ||
        CASE WHEN n=1 THEN '{"text":"Opening"}'::jsonb
          WHEN n=4 THEN '{"message_id":"metadata"}'::jsonb
          WHEN n=8 THEN '{"text":"Closing"}'::jsonb
          ELSE jsonb_build_object('call_id',n::text,'output','SECRET') END
      FROM generate_series(1,9) n
    `)
    const turns=(await send('turns',{mode:'index'})).json().refs.slice(0,2)
    const link=(await send('options',{request_id:randomUUID(),title:'Sparse',access:'public',
      redact:true,ttl_seconds:900,turns})).json()
    const path=new URL(link.url).pathname
    const first=await app.inject(path)
    expect(first.body).toContain('Opening')
    const page=async (html:string)=>{
      const cursor=html.match(/data-next="([^"]+)"/)![1]
      const response=await app.inject(path+'?page='+cursor)
      expect(response.statusCode).toBe(200)
      const body=response.json().html
      expect(body).toContain('data-cursor="'+cursor+'"')
      expect(body).not.toMatch(/SECRET|metadata|data-detail=|Opening/)
      return body as string
    }
    const pending=await page(first.body)
    expect(pending).not.toContain('<section')
    const visible=await page(pending)
    expect(visible).toContain('Closing')
    expect(visible).toContain('user_text #1 ')
    expect(visible).toContain('data-next=""')
    expect(await page(pending)).toBe(visible)
    // The same tool detail remains available only to an authenticated owner.
    const self=(await send('options',{request_id:randomUUID(),title:'Private',access:'self',
      redact:true,ttl_seconds:900,turns})).json()
    const readOwner=(page?:string,detail?:string)=>app.inject({method:'POST',url:'/api/auth/share-view',
      headers:{cookie:'account=owner'},payload:{token:new URL(self.url).pathname.split('/').pop(),page,detail}})
    const selfCursor=(await readOwner()).body.match(/data-next="([^"]+)"/)![1]
    expect((await readOwner(selfCursor)).json().html).toContain('data-detail="item-2"')
    expect((await readOwner(selfCursor,'item-2')).json().html).toContain('SECRET')
    await db.query(`UPDATE events SET payload=payload||'{"text":"edited"}' WHERE id=4`)
    const cursor=first.body.match(/data-next="([^"]+)"/)![1]
    expect((await app.inject(path+'?page='+cursor)).statusCode).toBe(404)
  } finally {
    await app.close()
    await db.query('DELETE FROM session_share_links')
  }
})

test.skipIf(!connectionString)('configured links freeze all 100 turns, enforce owner access and reject stale content',async()=>{
  const {app,db,send}=await shareFixture()
  try {
    const turns=[]
    let cursor
    do {
      const page=await send('turns',{cursor})
      expect(page.statusCode).toBe(200)
      turns.push(...page.json().turns)
      cursor=page.json().next
    } while(cursor)
    expect(turns).toHaveLength(100)
    expect(turns[99].id).toBe('9007199254741993')
    const intent={request_id:randomUUID(),title:'Title x@example.com',access:'self',redact:true,ttl_seconds:604800,
      turns:turns.slice(1).map(({id,version})=>({id,version}))}
    const result=await send('options',intent)
    expect(result.statusCode).toBe(200)
    const link=result.json()
    expect(link.turn_count).toBe(99)
    expect(Date.parse(link.expires_at)-Date.parse(link.created_at)).toBe(604800000)
    expect((await send('options',intent)).json().id).toBe(link.id)
    expect((await send('options',{...intent,access:'public'})).statusCode).toBe(409)
    expect((await send('request',{request_id:intent.request_id})).json().id).toBe(link.id)
    const path=new URL(link.url).pathname
    expect((await app.inject(path)).body).not.toMatch(/Title|user_text/)
    const read=(cookie:string,page?:string,detail?:string)=>app.inject({method:'POST',url:'/api/auth/share-view',
      headers:{cookie},payload:{token:path.split('/').pop(),page,detail}})
    expect((await read('account=other')).statusCode).toBe(404)
    const html=(await read('account=owner')).body
    expect(html).toContain('Title [邮箱已隐藏]')
    expect(html).toContain('user_text #2 ')
    expect(html).not.toMatch(/user_text #1 |x@example/)
    const first=html.match(/data-cursor="([^"]+)"/)![1]
    const next=html.match(/data-next="([^"]+)"/)![1]
    expect((await read('account=other',next)).statusCode).toBe(404)
    expect((await read('account=owner',next)).json().html).toContain('#18 ')
    expect((await read('account=other',first,'raw-'+turns[1].id)).statusCode).toBe(404)
    expect((await read('account=owner',first,'raw-'+turns[1].id)).json().html).not.toContain('x@example')
    const raw = {...intent,request_id:randomUUID(),access:'public',redact:false,ttl_seconds:900,turns:intent.turns.slice(0,1)}
    expect((await send('options',raw)).statusCode).toBe(400)
    const original = (await send('options',{...raw,confirmed:true})).json()
    const originalPath = new URL(original.url).pathname
    const unmasked = (await app.inject(originalPath)).body
    expect(unmasked).toContain('未脱敏')
    expect(unmasked).toContain('Title')
    expect(unmasked).not.toMatch(/example\.com|邮箱已隐藏/)
    await db.query(`INSERT INTO events(id,event_type,payload) VALUES(9007199254742995,'agent_text','{"turn_id":"2","text":"future content"}')`)
    expect((await app.inject(originalPath)).body).not.toContain('future content')
    await db.query(`UPDATE session_share_links SET created_at=created_at-interval '2 days',expires_at=expires_at-interval '2 days' WHERE id=$1`,[original.id])
    expect((await app.inject(originalPath)).statusCode).toBe(404)
    const pub=(await send('options',{...intent,request_id:randomUUID(),access:'public',ttl_seconds:86400,turns:intent.turns.slice(-1)})).json()
    const publicPath=new URL(pub.url).pathname
    expect((await app.inject(publicPath)).body).toContain('#100 ')
    await db.query("UPDATE events SET payload=payload||'{\"text\":\"unexpected edit\"}' WHERE id=$1",[turns[99].id])
    expect((await app.inject(publicPath)).statusCode).toBe(404)
    expect((await send('options',{...intent,request_id:randomUUID(),turns:intent.turns.slice(-1)})).statusCode).toBe(409)
    await store!.revoke(7,link.id)
    expect((await read('account=owner',next)).statusCode).toBe(404)
  } finally {
    await app.close()
    await db.query('DELETE FROM session_share_links')
  }
},60000)

test.skipIf(!connectionString)('configured links issued before page manifests keep their original projection hash',async()=>{
  const {app,db}=await shareFixture()
  try {
    const rows=(await db.query('SELECT * FROM events ORDER BY id LIMIT 3')).rows
    const ids=rows.map(r=>String(r.id))
    const version=createHash('sha256').update(JSON.stringify([ids,projectSelection(rows,false)])).digest('hex')
    const link=await store!.create(7,'s1',randomUUID(),{title:'Previous grant',access:'public',redact:true,
      ttl_seconds:900,fingerprint:'old',entries:[{ids,version}]})
    const token=await app.inject({url:'/api/share-links/'+link.id+'/url',headers:{authorization:'Bearer 7'}})
    const path=new URL(token.json().url).pathname
    const page=await app.inject(path)
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('user_text #1')
    expect(page.body).not.toContain('x@example')
    await db.query("UPDATE events SET payload=payload||'{\"text\":\"edited\"}' WHERE id=$1",[ids[0]])
    expect((await app.inject(path)).statusCode).toBe(404)
  } finally {
    await app.close()
    await db.query('DELETE FROM session_share_links')
  }
},30000)

test.skipIf(!connectionString)('Postgres atomic idempotency, fixed expiry, ownership, quota and deletion cascade',async()=>{
  const request=randomUUID()
  const records=await Promise.all(Array.from({length:8},()=>store!.create(7,'s1',request)))
  expect(new Set(records.map(r=>r.id)).size).toBe(1)
  const first=records[0]
  expect(+first.expires_at-+first.created_at).toBe(900000)
  expect(await store!.get(8,first.id)).toBeNull()
  expect(await store!.revoke(8,first.id)).toBeNull()
  await expect(store!.create(7,'s2',request)).rejects.toBeInstanceOf(ShareConflict)
  await store!.revoke(7,first.id)
  const replay=await store!.create(7,'s1',request)
  expect(replay.id).toBe(first.id);expect(replay.revoked_at).not.toBeNull();expect(+replay.expires_at).toBe(+first.expires_at)
  const fresh=await store!.create(7,'s1',randomUUID())
  expect(fresh.id).not.toBe(first.id)
  await pool!.query("UPDATE session_share_links SET created_at=created_at-interval '2 days',expires_at=expires_at-interval '2 days' WHERE id=$1",[first.id])
  expect((await store!.create(7,'s1',request)).id).toBe(first.id)
  expect((await store!.list(7)).map(r=>r.id)).toEqual([fresh.id])
  await pool!.query("UPDATE sessions SET user_id=8 WHERE session_id='s1'")
  expect(await store!.get(7,fresh.id)).toBeNull();expect(await store!.list(7)).toHaveLength(0)
  await pool!.query("UPDATE sessions SET user_id=7 WHERE session_id='s1'")
  await Promise.all(Array.from({length:99},()=>store!.create(7,'s2',randomUUID())))
  expect(await store!.list(7)).toHaveLength(100)
  await expect(store!.create(7,'s2',randomUUID())).rejects.toBeInstanceOf(ShareLimit)
  await store!.revoke(7,fresh.id)
  await store!.create(7,'s2',randomUUID())
  await pool!.query('DELETE FROM users WHERE id=7').catch(async()=>{
    await pool!.query("DELETE FROM sessions WHERE user_id=7; DELETE FROM users WHERE id=7")
  })
  expect((await pool!.query('SELECT count(*)::int AS n FROM session_share_links')).rows[0].n).toBe(0)
})
