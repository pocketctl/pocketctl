import type pg from 'pg'
import {requireTeamAccess} from './access.js'
import {TeamRepositoryError} from './repository.js'
import {serializeAttentionItem} from '../attention-inbox/dto.js'
import { mapAttentionEventRow, type AttentionProjectionRepositoryLike } from '../attention-inbox/projection-worker.js'
import { projectAttentionEvent } from '../attention-inbox/projector.js'
import type {AttentionInboxService} from '../attention-inbox/service.js'

import { readApprovalHistory, type ApprovalHistoryQuery } from './approval-history.js'
import {TeamCallApprovalPolicies} from './call-approval-policy.js'
import {serializeTeamInteractions, readTeamApprovalNotices} from './approval-notices.js'

// A Team interaction is a view of the owner Inbox item, never a second request.
export class TeamInteractionService {
 readonly policies: TeamCallApprovalPolicies
 constructor(
   private readonly pool: pg.Pool,
   private readonly inbox: AttentionInboxService,
   private readonly projectionRepository: AttentionProjectionRepositoryLike,
 ) { this.policies=new TeamCallApprovalPolicies(pool,inbox) }
 private async authorize(db:Pick<pg.Pool,'query'>,session:string,user:number,lock=false){
  await requireTeamAccess(db,user,lock)
  const r=await db.query(`SELECT m.membership_id,m.revision AS membership_revision,p.participant_id,p.revision AS participant_revision FROM collaboration_sessions s
    JOIN collaboration_teams t ON t.team_id=s.team_id AND t.state='active'
    JOIN collaboration_team_memberships m ON m.team_id=s.team_id AND m.user_id=$2 AND m.state='active'
    JOIN collaboration_session_participants p ON p.team_session_id=s.team_session_id AND p.user_id=$2 AND p.state='active'
    WHERE s.team_session_id=$1 ${lock?'FOR SHARE OF s,t,m,p':''}`,[session,user])
  if(!r.rows[0])throw new TeamRepositoryError('team_not_found','shared session not found')
  return r.rows[0]
 }
 // Older Relay workers could advance the Inbox cursor past a Claude/DSH approval.
 // Use the original source attached to the group's waiting notice, without replaying history.
 private async recoverPendingApprovals(client: pg.PoolClient, session: string, user: number, eventIds?: string[], trackMissing=false) {
   const pending = `
     FROM collaboration_calls c
     JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=$2
     JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=$2
     JOIN sessions s ON s.session_id=c.native_session_id AND s.daemon_id=d.daemon_id AND s.user_id=$2
     JOIN collaboration_events notice ON notice.call_id=c.call_id AND notice.kind='status' AND notice.content='waiting_owner'
     JOIN events source ON source.id=notice.native_source_event_id AND source.session_id=s.session_id
     WHERE c.team_session_id=$1 ${eventIds ? 'AND notice.event_id=ANY($3::text[])' : ''} AND c.state IN ('dispatched','accepted') AND c.outcome='waiting_owner'
       AND s.agent_type IN ('claude-code','dsh') AND d.collaboration_capabilities ? 'team_private_interactions_v2'
       AND source.event_type='approval_request' AND source.body_storage<>'cold'
       AND source.id>s.approval_closed_through_event_id AND attention_approval_expiry_reason(s.status,s.archived_at) IS NULL
       AND length(source.payload->>'request_id')>0
       AND NOT EXISTS (SELECT 1 FROM attention_items i WHERE i.user_id=$2 AND i.daemon_id=d.daemon_id
         AND i.session_id=s.session_id AND i.kind='approval' AND i.request_id=source.payload->>'request_id')
       AND NOT EXISTS (SELECT 1 FROM events r WHERE r.session_id=s.session_id AND r.event_type='approval_resolved'
         AND r.id>source.id AND (r.body_storage='cold' OR r.payload->>'request_id'=source.payload->>'request_id'))`
   // Take the projection cursor only when a missing request exists. Recheck against
   // a fresh snapshot after the lock, so a racing resolution or completed call wins.
   const params = eventIds ? [session,user,eventIds] : [session,user]
   const remaining = async (): Promise<string[] | null> => {
     if (!trackMissing) return []
     const missing = await client.query(`SELECT notice.event_id ${pending} LIMIT 21`,params)
     return missing.rows.length>20 ? null : missing.rows.map(row=>row.event_id)
   }
   const cursor = await client.query(`SELECT last_event_id FROM attention_projection_cursor cursor
     WHERE projector_name='attention-inbox-v1' AND EXISTS (
       SELECT 1 ${pending} AND source.id<=cursor.last_event_id
     ) FOR UPDATE SKIP LOCKED`, params)
   if (!cursor.rows.length) return remaining()
   const rows = await client.query(`SELECT DISTINCT ON (source.id)
       source.id,source.event_type,source.session_id,source.payload,source.created_at,
       s.user_id,s.daemon_id,s.agent_type,s.capabilities,s.control_mode,s.title AS session_title,
       s.status AS session_status,d.alias AS daemon_alias,d.hostname AS daemon_hostname
     ${pending} AND source.id<=$${params.length+1} ORDER BY source.id DESC LIMIT 20`, [...params,cursor.rows[0].last_event_id])
   for (const row of rows.rows) {
     const event = mapAttentionEventRow(row)
     event.capabilities.push('team_private_interactions_v2')
     const projection = projectAttentionEvent(event)
     if (projection?.operation === 'upsert') await this.projectionRepository.applyProjection(client, projection)
   }
   return remaining()
 }
 private async linkItems(client: pg.PoolClient,session:string,user:number,itemIds?:string[]){
   // The native session + authenticated daemon owner is the trusted join. The
   // request's immutable Inbox ID remains the action/CAS/idempotency authority.
   await client.query(`WITH matches AS (
     SELECT DISTINCT ON (i.item_id) i.item_id,c.team_session_id,c.binding_id,c.call_id,i.user_id
     FROM attention_items i JOIN collaboration_calls c ON c.native_session_id=i.session_id
     JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
     JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.owner_user_id=i.user_id
     LEFT JOIN collaboration_events e ON e.native_source_event_id=i.source_event_id
       AND e.kind='status' AND e.content='waiting_owner'
     WHERE c.team_session_id=$1 AND i.user_id=$2 ${itemIds ? 'AND i.item_id=ANY($3::uuid[])' : ''}
       AND (e.call_id=c.call_id OR (e.call_id IS NULL
         AND COALESCE(c.dispatched_at,c.created_at)<=i.created_at
         AND (c.finished_at IS NULL OR i.created_at<=c.finished_at)))
     ORDER BY i.item_id,c.created_at DESC,c.call_id
     ) INSERT INTO team_private_interaction_links(attention_item_id,team_session_id,binding_id,call_id,owner_user_id)
     SELECT m.item_id,m.team_session_id,m.binding_id,m.call_id,m.user_id FROM matches m
     LEFT JOIN team_private_interaction_links existing ON existing.attention_item_id=m.item_id
     WHERE existing.attention_item_id IS NULL OR (existing.team_session_id=m.team_session_id
       AND existing.owner_user_id=m.user_id AND existing.call_id IS DISTINCT FROM m.call_id)
     ON CONFLICT(attention_item_id) DO UPDATE SET call_id=EXCLUDED.call_id, binding_id=EXCLUDED.binding_id
       WHERE team_private_interaction_links.team_session_id=EXCLUDED.team_session_id
         AND team_private_interaction_links.owner_user_id=EXCLUDED.owner_user_id
         AND team_private_interaction_links.call_id IS DISTINCT FROM EXCLUDED.call_id`,itemIds ? [session,user,itemIds] : [session,user])
 }
 async sync(session:string,user:number,limit:number,query:ApprovalHistoryQuery){
   return readApprovalHistory(this.pool,session,user,limit,query,{
     authorize:(db)=>this.authorize(db,session,user,true),
     recover:(db,ids)=>this.recoverPendingApprovals(db,session,user,ids,true),
     link:(db,ids)=>this.linkItems(db,session,user,ids),
     policies:(db,full)=>this.policies.list(db,session,user,full),
   })
 }
 async list(session:string,user:number,limit=100){
  const client=await this.pool.connect()
  try{
   await client.query('BEGIN');await this.authorize(client,session,user,true)
   await this.recoverPendingApprovals(client,session,user)
   await this.linkItems(client,session,user)
   const rows=(await client.query(`SELECT i.*,l.call_id,a.state AS auto_state FROM team_private_interaction_links l JOIN attention_items i ON i.item_id=l.attention_item_id LEFT JOIN team_call_approval_attempts a ON a.item_id=i.item_id AND a.call_id=l.call_id
      WHERE l.team_session_id=$1 AND l.owner_user_id=$2 AND i.user_id=$2
      ORDER BY (i.state IN ('open','snoozed','submitting','result_unknown')) DESC,i.updated_at DESC,i.item_id DESC LIMIT $3`,[session,user,limit])).rows
   const approvals = await readTeamApprovalNotices(client, session,limit)
   const calls = await this.policies.list(client,session,user)
   await client.query('COMMIT')
   return {approval_groups_v1:true,...serializeTeamInteractions(rows,approvals),...(calls.length?{approval_calls:calls}:{}),...(rows.length>=limit || approvals.length>=limit?{more_approvals:true}:{}), private_cursor:rows.map(r=>`${r.item_id}:${r.revision}`).join(',')}
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
 }
 async submit(input:{sessionId:string;userId:number;itemId:string;idempotencyKey:string;expectedRevision:number;action:'once'|'reject'}){
  const client=await this.pool.connect()
  try{
   await client.query('BEGIN');await this.authorize(client,input.sessionId,input.userId,true)
   const link=await client.query(`SELECT l.attention_item_id FROM team_private_interaction_links l JOIN attention_items i ON i.item_id=l.attention_item_id JOIN daemons d ON d.daemon_id=i.daemon_id AND d.user_id=i.user_id WHERE l.team_session_id=$1 AND l.owner_user_id=$2 AND l.attention_item_id=$3 AND (i.provider NOT IN ('claude-code','dsh') OR d.collaboration_capabilities ? 'team_private_interactions_v2')`,[input.sessionId,input.userId,input.itemId])
   if(!link.rows[0])throw new TeamRepositoryError('team_not_found','interaction not found')
   // Hold the membership barrier through native Inbox admission. The original
   // service handles opposite actions, retries, unknown results and terminals.
   const result=await this.inbox.submitAction({userId:input.userId,itemId:input.itemId,idempotencyKey:input.idempotencyKey,request:{expectedRevision:input.expectedRevision,actionId:input.action}})
   await client.query('COMMIT')
   return result.outcome==='error'?{outcome:'error',code:result.code,...(result.item?{item:serializeAttentionItem(result.item)}:{})}:{...result,item:serializeAttentionItem(result.item)}
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
 }
}

// An older worker can advance its Inbox cursor over a provider it did not
// understand. Recover terminal facts from the original native event without
// moving that cursor backwards or creating another approval request.
export async function recoverTeamPrivateResolutions(pool:pg.Pool,repository:Pick<import('../attention-inbox/repository.js').AttentionInboxRepository,'applyProjection'>):Promise<number>{
 const client=await pool.connect()
 try{
  await client.query('BEGIN')
  // Keep each partial-index predicate explicit. Hashes narrow the native
  // lookup only: the full request ID, session and event kind must match.
  // Limit after finding receipts so an old unanswered item cannot starve later ones.
  const rows=(await client.query({name:'team-private-resolutions-v2',text:`
    WITH candidates AS MATERIALIZED (
      SELECT item_id,user_id,daemon_id,session_id,request_id,kind,provider,NULL::bigint AS after_id
        FROM attention_items WHERE context->>'team_native_request'='true'
          AND state IN ('open','snoozed','submitting','result_unknown')
      UNION ALL
      SELECT item_id,user_id,daemon_id,session_id,request_id,kind,provider,COALESCE(resolution_event_id,source_event_id,0)
        FROM attention_items WHERE context->>'team_native_request'='true'
          AND state='resolved' AND provider='claude-code' AND kind='approval'
          AND resolution->>'source'='daemon' AND resolution->>'reason'='claude_result_unconfirmed'
    )
    SELECT receipt.*,i.user_id,i.daemon_id,i.provider AS agent_type,s.control_mode,s.title AS session_title,s.status AS session_status
      FROM candidates i JOIN sessions s ON s.session_id=i.session_id AND s.user_id=i.user_id AND s.daemon_id=i.daemon_id
      CROSS JOIN LATERAL (
        SELECT id,event_type,session_id,payload,created_at,body_storage FROM events
          WHERE i.kind='approval' AND session_id=i.session_id AND event_type='approval_resolved'
            AND md5(payload->>'request_id')=md5(i.request_id) AND payload->>'request_id'=i.request_id
            AND (i.after_id IS NULL OR (id>i.after_id AND payload->>'reason'='claude_progress_observed'))
        UNION ALL
        SELECT id,event_type,session_id,payload,created_at,body_storage FROM events
          WHERE i.kind='question' AND session_id=i.session_id AND event_type='question_resolved'
            AND md5(payload->>'request_id')=md5(i.request_id) AND payload->>'request_id'=i.request_id
        ORDER BY id LIMIT 1
      ) receipt
      ORDER BY i.item_id LIMIT 50`})).rows
  for(const row of rows){
   if(row.body_storage==='cold')throw new Error('private interaction recovery requires native body reconciliation')
   const projection=projectAttentionEvent({eventId:Number(row.id),eventType:row.event_type,sessionId:row.session_id,payload:row.payload??{},userId:Number(row.user_id),daemonId:row.daemon_id,provider:row.agent_type,controlMode:row.control_mode,capabilities:['team_private_interactions_v2'],sessionTitle:row.session_title,sessionStatus:row.session_status,daemonAlias:null,daemonHostname:null,createdAt:new Date(row.created_at)})
   if(projection?.operation==='resolve')await repository.applyProjection(client,projection)
  }
  await client.query('COMMIT');return rows.length
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}
