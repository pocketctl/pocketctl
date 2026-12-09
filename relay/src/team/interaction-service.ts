import type pg from 'pg'
import {requireTeamAccess} from './access.js'
import {TeamRepositoryError} from './repository.js'
import {mapAttentionItemRow} from '../attention-inbox/repository.js'
import {serializeAttentionItem} from '../attention-inbox/dto.js'
import { mapAttentionEventRow, type AttentionProjectionRepositoryLike } from '../attention-inbox/projection-worker.js'
import { projectAttentionEvent } from '../attention-inbox/projector.js'
import type {AttentionInboxService} from '../attention-inbox/service.js'

import {TeamCallApprovalPolicies} from './call-approval-policy.js'
import {approvalState, readTeamApprovalNotices, type ApprovalState} from './approval-notices.js'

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
  const r=await db.query(`SELECT s.team_session_id FROM collaboration_sessions s
    JOIN collaboration_teams t ON t.team_id=s.team_id AND t.state='active'
    JOIN collaboration_team_memberships m ON m.team_id=s.team_id AND m.user_id=$2 AND m.state='active'
    JOIN collaboration_session_participants p ON p.team_session_id=s.team_session_id AND p.user_id=$2 AND p.state='active'
    WHERE s.team_session_id=$1 ${lock?'FOR SHARE OF s,t,m,p':''}`,[session,user])
  if(!r.rows[0])throw new TeamRepositoryError('team_not_found','shared session not found')
 }
 // Older Relay workers could advance the Inbox cursor past a Claude/DSH approval.
 // Use the original source attached to the group's waiting notice, without replaying history.
 private async recoverPendingApprovals(client: pg.PoolClient, session: string, user: number) {
   const pending = `
     FROM collaboration_calls c
     JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=$2
     JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=$2
     JOIN sessions s ON s.session_id=c.native_session_id AND s.daemon_id=d.daemon_id AND s.user_id=$2
     JOIN collaboration_events notice ON notice.call_id=c.call_id AND notice.kind='status' AND notice.content='waiting_owner'
     JOIN events source ON source.id=notice.native_source_event_id AND source.session_id=s.session_id
     WHERE c.team_session_id=$1 AND c.state IN ('dispatched','accepted') AND c.outcome='waiting_owner'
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
   const cursor = await client.query(`SELECT last_event_id FROM attention_projection_cursor cursor
     WHERE projector_name='attention-inbox-v1' AND EXISTS (
       SELECT 1 ${pending} AND source.id<=cursor.last_event_id
     ) FOR UPDATE SKIP LOCKED`, [session,user])
   if (!cursor.rows.length) return
   const rows = await client.query(`SELECT DISTINCT ON (source.id)
       source.id,source.event_type,source.session_id,source.payload,source.created_at,
       s.user_id,s.daemon_id,s.agent_type,s.capabilities,s.control_mode,s.title AS session_title,
       s.status AS session_status,d.alias AS daemon_alias,d.hostname AS daemon_hostname
     ${pending} AND source.id<=$3 ORDER BY source.id DESC LIMIT 20`, [session,user,cursor.rows[0].last_event_id])
   for (const row of rows.rows) {
     const event = mapAttentionEventRow(row)
     event.capabilities.push('team_private_interactions_v2')
     const projection = projectAttentionEvent(event)
     if (projection?.operation === 'upsert') await this.projectionRepository.applyProjection(client, projection)
   }
 }
 async list(session:string,user:number,limit=100){
  const client=await this.pool.connect()
  try{
   await client.query('BEGIN');await this.authorize(client,session,user,true)
   await this.recoverPendingApprovals(client,session,user)
   // The native session + authenticated daemon owner is the trusted join. The
   // request's immutable Inbox ID remains the action/CAS/idempotency authority.
   await client.query(`WITH matches AS (
     SELECT DISTINCT ON (i.item_id) i.item_id,c.team_session_id,c.binding_id,c.call_id,i.user_id
     FROM attention_items i JOIN collaboration_calls c ON c.native_session_id=i.session_id
     JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
     JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.owner_user_id=i.user_id
     LEFT JOIN collaboration_events e ON e.native_source_event_id=i.source_event_id
       AND e.kind='status' AND e.content='waiting_owner'
     WHERE c.team_session_id=$1 AND i.user_id=$2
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
         AND team_private_interaction_links.call_id IS DISTINCT FROM EXCLUDED.call_id`,[session,user])
   const rows=(await client.query(`SELECT i.*,l.call_id,a.state AS auto_state FROM team_private_interaction_links l JOIN attention_items i ON i.item_id=l.attention_item_id LEFT JOIN team_call_approval_attempts a ON a.item_id=i.item_id AND a.call_id=l.call_id
      WHERE l.team_session_id=$1 AND l.owner_user_id=$2 AND i.user_id=$2
      ORDER BY (i.state IN ('open','snoozed','submitting','result_unknown')) DESC,i.updated_at DESC,i.item_id DESC LIMIT $3`,[session,user,limit])).rows
   const approvals = await readTeamApprovalNotices(client, session,limit)
   const calls = await this.policies.list(client,session,user)
   await client.query('COMMIT')
   // Only a private item actually returned to this actor can replace its
   // public notice. Historical resolutions may never have had an Inbox item.
   const privateCalls = new Map(rows.map(row => [row.item_id, row.call_id]))
   const notices = new Map<string, { event_id: string; shared_state: ApprovalState }>()
   const shared_approvals = []
   for (const row of approvals) {
     const state = approvalState(row.state, row.receipt, row.claude_hook)
     if (row.item_id && privateCalls.get(row.item_id) === row.call_id && !notices.has(row.item_id)) {
       notices.set(row.item_id, {event_id: row.event_id, shared_state: state})
     } else {
       shared_approvals.push({event_id: row.event_id, created_at: row.created_at, call_id: row.call_id, provider: row.provider, state,...(state==='allowed' && row.auto_state==='sent'?{automatic:true}:{})})
     }
   }
   const items = rows.map(row => {
     const item = serializeAttentionItem(mapAttentionItemRow(row))
     const receipt = row.resolution?.source === 'daemon' ? row.resolution : null
     const hook = row.provider === 'claude-code' && !row.context?.approval_kind && Boolean(row.context?.tool)
     return {...item, call_id: row.call_id,...(row.auto_state ? {auto_state:row.auto_state} : {}), ...(row.kind === 'approval'
       ? notices.get(row.item_id) ?? {shared_state: approvalState(row.state, receipt, hook)} : {})}
   })
   return {approval_groups_v1:true,items, shared_approvals,...(calls.length?{approval_calls:calls}:{}),...(rows.length>=limit || approvals.length>=limit?{more_approvals:true}:{}), private_cursor:rows.map(r=>`${r.item_id}:${r.revision}`).join(',')}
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
  const rows=(await client.query(`SELECT DISTINCT ON(i.item_id) e.id,e.event_type,e.session_id,e.payload,e.created_at,e.body_storage,
      i.user_id,i.daemon_id,i.provider AS agent_type,s.control_mode,s.title AS session_title,s.status AS session_status
    FROM attention_items i JOIN sessions s ON s.session_id=i.session_id AND s.user_id=i.user_id AND s.daemon_id=i.daemon_id
    JOIN events e ON e.session_id=i.session_id AND e.payload->>'request_id'=i.request_id
    WHERE i.context->>'team_native_request'='true' AND (
        i.state IN ('open','snoozed','submitting','result_unknown')
        OR (i.state='resolved' AND i.provider='claude-code' AND i.kind='approval'
          AND i.resolution->>'source'='daemon' AND i.resolution->>'reason'='claude_result_unconfirmed'
          AND e.event_type='approval_resolved' AND e.payload->>'reason'='claude_progress_observed'
          AND e.id>COALESCE(i.resolution_event_id,i.source_event_id,0)))
      AND e.event_type=CASE WHEN i.kind='approval' THEN 'approval_resolved' ELSE 'question_resolved' END
    ORDER BY i.item_id,e.id ASC LIMIT 50`)).rows
  for(const row of rows){
   if(row.body_storage==='cold')throw new Error('private interaction recovery requires native body reconciliation')
   const projection=projectAttentionEvent({eventId:Number(row.id),eventType:row.event_type,sessionId:row.session_id,payload:row.payload??{},userId:Number(row.user_id),daemonId:row.daemon_id,provider:row.agent_type,controlMode:row.control_mode,capabilities:['team_private_interactions_v2'],sessionTitle:row.session_title,sessionStatus:row.session_status,daemonAlias:null,daemonHostname:null,createdAt:new Date(row.created_at)})
   if(projection?.operation==='resolve')await repository.applyProjection(client,projection)
  }
  await client.query('COMMIT');return rows.length
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}
