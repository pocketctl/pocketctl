import type pg from 'pg'
import type {AttentionInboxService} from '../attention-inbox/service.js'
import {TeamRepositoryError} from './repository.js'

export type ApprovalMode = 'off' | 'all' | 'search'

// Re-resolve the original receiver and owner at each dispatch. A revived
// binding or rejoined participant has a different revision and needs a new grant.
const scope = `FROM collaboration_calls c
 JOIN collaboration_sessions s ON s.team_session_id=c.team_session_id AND s.state='active'
 JOIN collaboration_teams t ON t.team_id=s.team_id AND t.state='active'
 JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.team_session_id=s.team_session_id
   AND b.offer_id=c.offer_id AND b.state='active'
 JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.team_id=t.team_id AND o.owner_user_id=b.owner_user_id
   AND o.state='active' AND o.provider='claude-code'
 JOIN collaboration_team_memberships m ON m.team_id=t.team_id AND m.user_id=o.owner_user_id AND m.state='active'
 JOIN collaboration_session_participants p ON p.team_session_id=s.team_session_id AND p.user_id=o.owner_user_id AND p.state='active'
 JOIN users u ON u.id=o.owner_user_id AND u.team_enabled
 JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=u.id AND d.collaboration_capabilities ? 'team_private_interactions_v2'
 JOIN sessions n ON n.session_id=c.native_session_id AND n.daemon_id=d.daemon_id AND n.user_id=u.id AND n.agent_type='claude-code'`
const live = `c.state IN ('accepted','dispatched') AND c.finished_at IS NULL`
const scopeKey = `jsonb_build_array(c.native_session_id,b.binding_id,b.revision,o.offer_id,o.revision,m.revision,p.revision)::text`
const lockScope = 'FOR SHARE OF c,s,t,b,o,m,p,u'
const grantJoin = `JOIN team_call_approval_policies g ON g.call_id=c.call_id AND g.owner_user_id=u.id AND g.scope_key=${scopeKey}`
const enabled = `g.mode<>'off' AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())`
const hasQuotaOrReservation = `(g.remaining IS NULL OR g.remaining>0 OR EXISTS(SELECT 1 FROM team_call_approval_attempts a
 WHERE a.call_id=g.call_id AND a.policy_revision=g.revision AND a.state='reserved'))`
const valid = `${live} AND ${enabled}`
const candidate = `JOIN collaboration_events e ON e.team_session_id=c.team_session_id AND e.call_id=c.call_id
 AND e.author_offer_id=c.offer_id AND e.kind='status' AND e.content='waiting_owner'
 JOIN attention_items i ON i.source_event_id=e.native_source_event_id AND i.session_id=c.native_session_id
 AND i.user_id=u.id AND i.daemon_id=d.daemon_id AND i.provider='claude-code' AND i.kind='approval'`
const eligible = `i.state='open' AND (i.expires_at IS NULL OR i.expires_at>clock_timestamp())
 AND i.allowed_actions @> '[{"id":"once"}]' AND (g.mode='all' OR i.context->>'tool'='WebSearch')`

export class TeamCallApprovalPolicies {
 private timer?: ReturnType<typeof setTimeout>
 private running = false
 private inFlight?: Promise<void>

 constructor(private readonly pool: pg.Pool, private readonly inbox: AttentionInboxService) {}

 start() {
  if (this.running) return
  this.running = true
  const poll = () => {
   this.inFlight = this.runOnce().catch(error => {
    console.error('[team-call-approvals] dispatch deferred', {code: error?.code ?? 'dispatch_failed'})
   }).finally(() => {
    if (!this.running) return
    this.timer = setTimeout(poll, 500)
    this.timer.unref()
   })
  }
  poll()
 }

 async stop() {
  this.running = false
  clearTimeout(this.timer)
  await this.inFlight
 }

 async list(db: pg.PoolClient, session: string, user: number) {
  return (await db.query(`SELECT c.call_id,coalesce(g.revision,0) AS revision,
    CASE WHEN g.scope_key=${scopeKey} AND (g.expires_at IS NULL OR g.expires_at>now()) AND
      (g.remaining IS NULL OR g.remaining>0 OR EXISTS(SELECT 1 FROM team_call_approval_attempts a WHERE a.call_id=c.call_id AND a.policy_revision=g.revision AND a.state='reserved'))
      THEN g.mode ELSE 'off' END AS mode,g.remaining,g.expires_at,
    (SELECT count(*)::int FROM team_call_approval_attempts a JOIN attention_items i USING(item_id)
     WHERE a.call_id=c.call_id AND a.state='sent' AND i.state='resolved' AND i.resolution->>'source'='daemon'
       AND (i.resolution->>'approved'='true' OR i.resolution->>'action'='once')) AS approved
    ${scope} LEFT JOIN team_call_approval_policies g ON g.call_id=c.call_id
    WHERE c.team_session_id=$1 AND u.id=$2 AND ${live}`,[session,user])).rows
 }

 async set(session: string, user: number, call: string, mode: ApprovalMode, expected: number) {
  const db=await this.pool.connect()
  try {
   await db.query('BEGIN')
   const owner=(await db.query(`SELECT ${scopeKey} AS key ${scope} WHERE c.team_session_id=$1 AND u.id=$2 AND c.call_id=$3 AND ${live} ${lockScope}`,[session,user,call])).rows[0]
   if (!owner) throw new TeamRepositoryError('team_not_found','Active call unavailable')
   const values=[call,user,mode,owner.key,expected]
   const updated=await db.query(`INSERT INTO team_call_approval_policies(call_id,owner_user_id,revision,mode,scope_key,remaining,expires_at)
    SELECT $1,$2,1,$3,$4,CASE WHEN $3='search' THEN 20 END,CASE WHEN $3='search' THEN now()+interval '10 minutes' END
    WHERE $5::int=0 OR EXISTS(SELECT 1 FROM team_call_approval_policies WHERE call_id=$1)
    ON CONFLICT(call_id) DO UPDATE SET mode=excluded.mode,revision=team_call_approval_policies.revision+1,
     scope_key=excluded.scope_key,remaining=excluded.remaining,expires_at=excluded.expires_at,last_scan=NULL
     WHERE team_call_approval_policies.owner_user_id=$2 AND team_call_approval_policies.revision=$5
    RETURNING revision`,values)
   if (!updated.rowCount) throw new TeamRepositoryError('revision_conflict','Refresh the approval policy')
   await db.query('COMMIT')
   return {revision:updated.rows[0].revision}
  } catch(e) {await db.query('ROLLBACK');throw e} finally {db.release()}
 }

 // Reserving the quota and stable request keys before contacting the daemon
 // makes worker restarts safe, including a crash between admission and receipt.
 private async reserve() {
  // Avoid planning the full authorization join on idle polls. A positive probe
  // only admits the ordinary transaction, which rechecks the grant under lock.
  const pendingPolicy = await this.pool.query(`SELECT 1 FROM team_call_approval_policies g
    WHERE ${enabled} AND ${hasQuotaOrReservation}
      AND EXISTS(SELECT 1 FROM collaboration_calls c WHERE c.call_id=g.call_id AND ${live})
    LIMIT 1`)
  if (!pendingPolicy.rowCount) return []
  const db=await this.pool.connect()
  try {
   await db.query('BEGIN')
   const grant=(await db.query(`SELECT c.call_id,g.revision,g.remaining ${scope} ${grantJoin}
    WHERE ${valid} AND ${hasQuotaOrReservation}
    ORDER BY g.last_scan NULLS FIRST,c.call_id LIMIT 1 FOR UPDATE OF g SKIP LOCKED`)).rows[0]
   if (!grant) {await db.query('COMMIT');return []}
   const inserted=await db.query(`INSERT INTO team_call_approval_attempts(item_id,call_id,policy_revision,item_revision)
    SELECT i.item_id,c.call_id,g.revision,i.revision ${scope} ${grantJoin} ${candidate}
     WHERE c.call_id=$1 AND ${valid} AND ${eligible} AND NOT EXISTS(SELECT 1 FROM team_call_approval_attempts a WHERE a.item_id=i.item_id AND (a.state<>'reserved' OR a.policy_revision=g.revision))
     ORDER BY e.event_seq LIMIT $2 ON CONFLICT(item_id) DO UPDATE SET policy_revision=excluded.policy_revision
     WHERE team_call_approval_attempts.state='reserved' AND team_call_approval_attempts.call_id=excluded.call_id`,[grant.call_id,Math.min(8,grant.remaining ?? 8)])
   await db.query('UPDATE team_call_approval_policies SET last_scan=now(),remaining=remaining-$2 WHERE call_id=$1',[grant.call_id,inserted.rowCount])
   const work=await db.query(`SELECT item_id FROM team_call_approval_attempts WHERE call_id=$1 AND policy_revision=$2 AND state='reserved' ORDER BY item_id LIMIT 8`,[grant.call_id,grant.revision])
   await db.query('COMMIT')
   return work.rows.map(row=>String(row.item_id))
  } catch(e) {await db.query('ROLLBACK');throw e} finally {db.release()}
 }

 private async send(item: string) {
  const db=await this.pool.connect()
  try {
   await db.query('BEGIN')
   const row=(await db.query(`SELECT u.id AS owner,a.action_key,a.item_revision,i.state AS item_state,i.revision,
    (${eligible}) AS eligible ${scope} ${grantJoin} ${candidate}
    JOIN team_call_approval_attempts a ON a.call_id=c.call_id AND a.item_id=i.item_id AND a.policy_revision=g.revision
    WHERE a.item_id=$1 AND a.state='reserved' AND ${valid}
    FOR SHARE OF g,c,s,t,b,o,m,p,u FOR UPDATE OF a SKIP LOCKED`,[item])).rows[0]
   if (row) {
    let state='skipped'
    // A matching durable receipt can survive a crash after the original send.
    const prior=(await db.query('SELECT status FROM attention_action_receipts WHERE user_id=$1 AND item_id=$2 AND idempotency_key=$3',[row.owner,item,row.action_key])).rows[0]
    if (prior) {
     if (prior.status === 'accepted') state='sent'
     if (prior.status === 'rejected') state='failed'
    }
    else if (row.eligible && Number(row.revision)===Number(row.item_revision)) {
     const result=await this.inbox.submitAction({userId:row.owner,itemId:item,idempotencyKey:row.action_key,
      request:{actionId:'once',expectedRevision:Number(row.item_revision)},automatic:true})
     if (result.outcome==='submitted' || result.outcome==='already_submitted') state='sent'
     else if (result.outcome==='error') state='failed'
    }
    await db.query('UPDATE team_call_approval_attempts SET state=$2 WHERE item_id=$1',[item,state])
   }
   await db.query('COMMIT')
  } catch(e) {await db.query('ROLLBACK');throw e} finally {db.release()}
 }

 async runOnce() {
  for (const id of await this.reserve()) await this.send(id)
 }
}
