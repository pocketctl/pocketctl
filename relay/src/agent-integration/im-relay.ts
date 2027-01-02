import type pg from 'pg'
import type { AttentionInboxConfig } from '../attention-inbox/types.js'
import { personalItemSQL } from '../attention-inbox/approval-lifecycle.js'
import { personalTeamBindingSQL } from '../team/personal-session-binding.js'
import type { Scope, Target } from './im.js'
import type { IMPorts } from './durable-im.js'
import { digest } from './im-repository.js'

// The policy adapter owns the revocation generation. A new grant may not revive an old subscription.
export function relayProjection(config:AttentionInboxConfig,
  authorize:(db:pg.PoolClient,scope:Scope)=>Promise<string|null>):Pick<IMPorts,'grant'|'latest'> {
  return {
    async grant(db,s) {
      if (!config.enabled || config.mode==='off') return null
      const epoch=await authorize(db,s)
      if (!epoch) return null
      const row=(await db.query(`SELECT d.registration_id,s.agent_type FROM sessions s
        JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
        WHERE s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3 AND s.id::text=$4
          AND s.sync_stopped_at IS NULL AND s.archived_at IS NULL AND s.parent_session_id IS NULL
          AND NOT COALESCE(s.is_subagent,false) AND s.content_state NOT IN ('deleted','deleting')
          AND s.source='daemon' AND s.control_mode='managed' AND s.agent_type IN ('codex','opencode')
          AND NOT EXISTS(SELECT 1 FROM deleted_sessions WHERE session_id=s.session_id)
          AND ${personalTeamBindingSQL} IS NULL FOR SHARE OF s,d`,[s.userId,s.daemonId,s.sessionId,s.row])).rows[0]
      if (!row?.registration_id || !config.providers[row.agent_type as 'codex'|'opencode']?.projection) return null
      return digest(epoch,row.registration_id,row.agent_type)
    },
    async latest(db,scope,itemId):Promise<Target|null> {
      const {userId,daemonId,sessionId,row}=scope
      const args=[userId,daemonId,sessionId,row,itemId]
      const terminal=itemId.startsWith('turn:')
      const common=`FROM sessions s JOIN events ev ON ev.session_id=s.session_id AND ev.user_id=s.user_id`
      const owned=`s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3 AND s.id::text=$4
        AND NOT ev.owner_retired AND ev.payload->>'turn_id'<>''`
      const result=await db.query(terminal ? `
        SELECT ev.id,ev.payload->>'turn_id' AS turn,ev.payload->>'turn_status' AS state,
          1 AS revision,ev.payload->>'request_id' AS request_id
        ${common} WHERE ${owned} AND 'turn:'||ev.id::text=$5 AND ev.event_type='turn_status'
          AND ev.payload->>'turn_status' IN ('completed','failed')
          AND NOT EXISTS(SELECT 1 FROM events newer WHERE newer.session_id=s.session_id
            AND newer.id>ev.id AND newer.event_type IN ('turn_status','user_text'))
        FOR SHARE OF ev` : `
        SELECT ev.id,ev.payload->>'turn_id' AS turn,i.state,i.revision,i.request_id,i.expires_at
        ${common} JOIN attention_items i ON i.user_id=s.user_id AND i.daemon_id=s.daemon_id
          AND i.session_id=s.session_id AND i.source_event_id=ev.id
        WHERE ${owned} AND i.item_id::text=$5 AND ${personalItemSQL}
          AND ev.payload->>'request_id'=i.request_id AND ev.event_type=i.kind||'_request'
          AND ev.id>s.approval_closed_through_event_id
          AND NOT EXISTS(SELECT 1 FROM events newer WHERE newer.session_id=s.session_id
            AND newer.id>ev.id AND newer.event_type IN (i.kind||'_resolved',i.kind||'_request')
            AND newer.payload->>'request_id'=i.request_id)
        FOR SHARE OF ev,i`,args)
      const r=result.rows[0]
      return r ? {userId,daemonId,sessionId,row,itemId,turn_id:r.turn,event_id:String(r.id),
        request_id:r.request_id ?? '',revision:Number(r.revision),state:r.state,
        expiresAt:r.expires_at?.getTime() ?? null} : null
    },
  }
}
