import { createHash } from 'node:crypto'
import type pg from 'pg'
import {beforeAll,afterAll,describe,test,expect} from 'vitest'
import {TeamReadStateService} from '../team/read-state-service.js'
import {teamV2DatabaseEnabled,teamV2Pool,humanTeamFixture} from './fixtures/team-v2.js'
;(teamV2DatabaseEnabled?describe:describe.skip)('Team sync and reads (PostgreSQL)',()=>{
 let pool:pg.Pool
 beforeAll(async()=>{pool=await teamV2Pool()});afterAll(async()=>{if(pool){await pool.query('TRUNCATE users,daemons RESTART IDENTITY CASCADE');await pool.end()}})
 test('pages to an explicit completed interval, reconciles only own requests and resets retained history',async()=>{
  const f=await humanTeamFixture(pool)
  const messages=[]
  for(let n=0;n<5;n++)messages.push(await f.send(`message-${n}`))
  const first=await f.service.listEvents(f.session.id,f.users[1],0,2)
  expect(first).toMatchObject({shared_high_water:5,completed_through:2,next_cursor:2,reset_required:false})
  expect((await f.service.listEvents(f.session.id,f.users[1],4,2))).toMatchObject({shared_high_water:5,completed_through:5,next_cursor:null})
  expect((await f.service.messageByRequest(f.session.id,f.users[0],'message-0')).event.id).toBe(messages[0].event.id)
  await expect(f.service.messageByRequest(f.session.id,f.users[1],'message-0')).rejects.toMatchObject({code:'team_not_found'})
  await pool.query(`UPDATE collaboration_sessions SET retained_after_seq=3 WHERE team_session_id=$1`,[f.session.id])
  const reset=await f.service.listEvents(f.session.id,f.users[1],1,20)
  expect(reset).toMatchObject({reset_required:true,retained_after_seq:3,completed_through:5})
  expect(reset.events.map(e=>e.event_seq)).toEqual([4,5])
 })
 test('validates the retained public window, including edits, deletions and participant removal', async () => {
  const f = await humanTeamFixture(pool), viewer = f.users[1]
  for (const message of ['one','two','three']) await f.send(message)
  const read = (after: number, verify?: number) => f.service.listEvents(f.session.id, viewer, after, 100, true, verify)
  const initial = await read(0)
  const digest = (rows: typeof initial.events) => createHash('sha256').update(rows.map(row => row.history_token).join('')).digest('hex')
  expect(initial.events.every(row => /^[0-9a-f]{32}$/.test(row.history_token!))).toBe(true)
  await f.send('new')
  expect(await read(3,0)).toMatchObject({window_version:digest(initial.events),events:[{content:'new'}]})
  await pool.query('UPDATE collaboration_sessions SET retained_after_seq=1 WHERE team_session_id=$1',[f.session.id])
  expect((await read(3,0)).window_version).toBe(digest(initial.events.slice(1)))
  await pool.query("UPDATE collaboration_events SET content='corrected' WHERE event_id=$1",[initial.events[1].id])
  const modified = (await read(3,0)).window_version
  expect(modified).not.toBe(digest(initial.events.slice(1)))
  await pool.query('DELETE FROM collaboration_events WHERE event_id=$1',[initial.events[1].id])
  expect((await read(3,0)).window_version).not.toBe(modified)
  await f.service.removeParticipant({sessionId:f.session.id,actorUserId:f.users[0],userId:viewer,expectedRevision:1,requestId:'remove'})
  await expect(read(3,0)).rejects.toMatchObject({code:'team_not_found'})
 })
 test('summarizes an entire public agent stream without changing unread counts or event bytes',async()=>{
  const f=await humanTeamFixture(pool),reads=new TeamReadStateService(pool)
  await f.send('preview stream')
  // Use a distinct test Call identity; public stream reads do not depend on a live provider.
  const call='preview-'+f.key
  for(const [index,content] of ['{"action":"complete","summary":"可读结论",','"todo":','[]}'].entries()) {
   await pool.query(`INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content,call_id) VALUES($1,$2,$3,'agent_message',$4,$5)`,['stream-'+f.key+'-'+index,f.session.id,index+2,content,call])
  }
  await pool.query(`UPDATE collaboration_sessions SET latest_event_seq=4 WHERE team_session_id=$1`,[f.session.id])
  expect(await reads.summary(f.session.id,f.users[1])).toMatchObject({preview:'可读结论',unread_count:2})
  expect((await pool.query(`SELECT content FROM collaboration_events WHERE team_session_id=$1 ORDER BY event_seq DESC LIMIT 1`,[f.session.id])).rows[0].content).toBe('[]}')
  await f.send('member follow-up')
  expect(await reads.summary(f.session.id,f.users[1])).toMatchObject({preview:'member follow-up',unread_count:3})
 })
 test('keeps device read positions monotonic, rejects future cursors and excludes own/system messages',async()=>{
  const f=await humanTeamFixture(pool),reads=new TeamReadStateService(pool)
  await f.send('own',f.users[1]);await f.send('incoming-1');await f.send('incoming-2')
  expect(await reads.summary(f.session.id,f.users[1])).toMatchObject({unread_count:2,preview:'incoming-2'})
  await Promise.all([reads.advance(f.session.id,f.users[1],3),reads.advance(f.session.id,f.users[1],1)])
  expect(await reads.summary(f.session.id,f.users[1])).toMatchObject({unread_count:0,read_event_seq:3})
  await expect(reads.advance(f.session.id,f.users[1],4)).rejects.toMatchObject({code:'invalid_state'})
  await f.service.removeParticipant({sessionId:f.session.id,actorUserId:f.users[0],userId:f.users[1],expectedRevision:1,requestId:'remove'})
  await expect(reads.advance(f.session.id,f.users[1],3)).rejects.toMatchObject({code:'team_not_found'})
 })
})
