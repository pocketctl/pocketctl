import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {settleQuotaReservation} from '../../quota.js'
import {initDB, upsertSession} from '../../db.js'
import {TeamSessionService} from '../../team/session-service.js'
export const teamV2DatabaseEnabled=process.env.RUN_POSTGRES_INTEGRATION==='1' && Boolean(process.env.TEST_DATABASE_URL)
export async function teamV2Pool() {
  const url=new URL(process.env.TEST_DATABASE_URL!)
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/team_relay_test'||url.username!=='team_relay_test') throw new Error('isolated Team database required')
  const pool=new pg.Pool({connectionString:url.toString()});await initDB(pool);return pool
}
export async function humanTeamFixture(pool:pg.Pool) {
  const key=randomUUID(),teamId=`t-${key}`
  const users=(await pool.query(`INSERT INTO users(email,password_hash,team_enabled) VALUES($1,'x',true),($2,'x',true),($3,'x',true) RETURNING id`,[`${key}-a@example.test`,`${key}-b@example.test`,`${key}-c@example.test`])).rows.map(r=>Number(r.id))
  await pool.query(`INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES($1,'v2 fixture',$2)`,[teamId,users[0]])
  for(const u of users) await pool.query(`INSERT INTO collaboration_team_memberships(membership_id,team_id,user_id,role) VALUES($1,$2,$3,$4)`,[`m-${key}-${u}`,teamId,u,u===users[0]?'admin':'member'])
  const service=new TeamSessionService(pool)
  const session=await service.createSession({teamId,actorUserId:users[0],title:'v2 conversation',taskId:null,offerIds:[],participantUserIds:users.slice(1),requestId:key})
  const send=(requestId:string,actor=users[0])=>service.appendMessage({sessionId:session.id,actorUserId:actor,requestId,content:requestId,targetMode:'discussion',targetOfferIds:[],referenceEventId:null})
  return {key,teamId,users,service,session,send}
}

// Model the session_created receipt for tests that directly bind a synthetic
// native thread and later dispatch a continuation on that same thread.
export async function materializeFixtureSession(pool: pg.Pool, call: string, finished = false) {
  const {rows: [row]} = await pool.query(`SELECT c.native_session_id, c.quota_reservation_id, c.provider_request_id,
    o.daemon_id, o.provider, o.owner_user_id FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
    WHERE c.call_id=$1`, [call])
  await upsertSession(pool,row.native_session_id,row.daemon_id,row.provider,'/fixture',finished?'completed':'idle',
    'Fixture','daemon',undefined,row.owner_user_id,undefined,'managed')
  if (row.quota_reservation_id) {
    await settleQuotaReservation(pool, {
      reservationId: row.quota_reservation_id, userId: row.owner_user_id, daemonId: row.daemon_id,
      requestId: row.provider_request_id, operation: 'create', sessionId: row.native_session_id,
    }, 'session_created')
  }
}
