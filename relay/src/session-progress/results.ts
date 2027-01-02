import type pg from 'pg'
import {watchable} from '../session-watch/progress.js'
import {historySessionSQL} from '../session-history/postgres-reader.js'

// Delivery claims erase device_ids and watch_id, never recipient or return_ref.
export async function recentResults(pool:pg.Pool,user:number,query:Record<string,string>,ref?:string){
  const key=ref||query.before
  if(key && (typeof key!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key)))return
  const rows=(await pool.query(`SELECT t.return_ref,t.result_event::text event_id,t.created_at,t.failure,s.id::text AS row,
    s.session_id,s.daemon_id,s.title,d.hostname
    FROM session_watch_terminals t JOIN sessions s ON s.id=t.session_row AND s.user_id=t.recipient
    JOIN daemons d USING(daemon_id,user_id)
    JOIN events e ON e.id=t.result_event AND e.session_id=s.session_id AND NOT e.owner_retired
      AND (e.user_id IS NULL OR e.user_id=t.recipient) AND e.event_type IN ('turn_status','session_status')
    WHERE t.recipient=$1 AND ${watchable} AND ${historySessionSQL('s','$1')}
    AND ($3::text IS NULL OR s.daemon_id=$3)
    AND ($2::uuid IS NULL OR ${ref?'t.return_ref=$2':'(t.created_at,t.return_ref)<(SELECT created_at,return_ref FROM session_watch_terminals WHERE recipient=$1 AND return_ref=$2)'})
    ORDER BY t.created_at DESC,t.return_ref DESC LIMIT 31`,[user,key||null,query.daemon_id||null])).rows
  return ref?rows[0]:{results:rows.slice(0,30),next:rows.length>30?rows[29].return_ref:null}
}
