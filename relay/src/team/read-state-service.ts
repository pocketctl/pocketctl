import type pg from 'pg'
import {requireTeamAccess} from './access.js'
import {TeamRepositoryError} from './repository.js'
import {teamMessagePreview} from './message-preview.js'

export class TeamReadStateService {
 constructor(private readonly pool:pg.Pool){}
 private async authorize(db:Pick<pg.Pool,'query'>,sessionId:string,userId:number,lock=false) {
  await requireTeamAccess(db,userId,lock)
  const row=(await db.query(`SELECT s.* FROM collaboration_sessions s
   JOIN collaboration_teams t ON t.team_id=s.team_id AND t.state='active'
   JOIN collaboration_team_memberships m ON m.team_id=s.team_id AND m.user_id=$2 AND m.state='active'
   JOIN collaboration_session_participants p ON p.team_session_id=s.team_session_id AND p.user_id=$2 AND p.state='active'
   WHERE s.team_session_id=$1 ${lock?'FOR SHARE OF s,t,m,p':''}`,[sessionId,userId])).rows[0]
  if(!row) throw new TeamRepositoryError('team_not_found','shared session not found')
  return row
 }
 async advance(sessionId:string,userId:number,eventSeq:number) {
  const client=await this.pool.connect()
  try {
   await client.query('BEGIN')
   const session=await this.authorize(client,sessionId,userId,true)
   if(!Number.isSafeInteger(eventSeq)||eventSeq<0||eventSeq>Number(session.latest_event_seq)) throw new TeamRepositoryError('invalid_state','read position exceeds shared high water')
   const row=(await client.query(`INSERT INTO team_read_positions(team_session_id,user_id,event_seq) VALUES($1,$2,$3)
     ON CONFLICT(team_session_id,user_id) DO UPDATE SET event_seq=GREATEST(team_read_positions.event_seq,EXCLUDED.event_seq),updated_at=NOW() RETURNING event_seq`,[sessionId,userId,eventSeq])).rows[0]
   await client.query('COMMIT');return {event_seq:Number(row.event_seq)}
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
 }
 async summary(sessionId:string,userId:number) {
  await this.authorize(this.pool,sessionId,userId)
  return (await authorizedReadSummaries(this.pool,[sessionId],userId)).get(sessionId)!
 }
}

// Callers supply only authorized rooms. The listing uses one read snapshot
// for membership, the complete set of summaries, and the two roster queries.
export async function authorizedReadSummaries(db:Pick<pg.Pool,'query'>, sessionIds:string[], userId:number) {
  // Keep the unread range parameterized by room and read position. A
  // grouped join can scan unrelated history even if every room is read.
  const {rows} = await db.query(`
    SELECT v.team_session_id, COALESCE(r.event_seq,0) AS read_event_seq,
      (SELECT COUNT(DISTINCT CASE WHEN e.kind='agent_message' AND e.call_id IS NOT NULL THEN 'call:'||e.call_id ELSE e.event_id END)
       FROM collaboration_events e
       WHERE e.team_session_id=v.team_session_id AND e.event_seq>COALESCE(r.event_seq,0)
         AND e.kind IN ('member_message','agent_message') AND (e.author_user_id IS NULL OR e.author_user_id<>$2)) AS unread_count,
      latest.kind AS preview_kind,
      CASE WHEN latest.kind='agent_message' AND latest.call_id IS NOT NULL THEN
        (SELECT string_agg(part.content,'' ORDER BY part.event_seq) FROM collaboration_events part
         WHERE part.team_session_id=v.team_session_id AND part.kind='agent_message' AND part.call_id=latest.call_id AND part.event_seq<=latest.event_seq)
        ELSE latest.content END AS preview
    FROM unnest($1::text[]) v(team_session_id)
    LEFT JOIN team_read_positions r ON r.team_session_id=v.team_session_id AND r.user_id=$2
    LEFT JOIN LATERAL (SELECT e.kind,e.call_id,e.content,e.event_seq FROM collaboration_events e
      WHERE e.team_session_id=v.team_session_id AND e.kind IN ('member_message','agent_message')
      ORDER BY e.event_seq DESC LIMIT 1) latest ON true`, [sessionIds,userId])
  return new Map(rows.map(row => [String(row.team_session_id), {
    read_event_seq: Number(row.read_event_seq),
    unread_count: Number(row.unread_count),
    preview: teamMessagePreview(row.preview ?? null, row.preview_kind ?? null),
  }]))
}
