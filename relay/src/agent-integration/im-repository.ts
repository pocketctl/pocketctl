import type pg from 'pg'
import { createHash } from 'node:crypto'

export const digest = (...fields: unknown[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex')

// Registered only by the integration owner, after users and sessions.
export const personalIMSchema = `
CREATE TABLE IF NOT EXISTS pilot_im_states (
  token_hash text PRIMARY KEY, tenant text NOT NULL, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  valid_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes'
);
CREATE TABLE IF NOT EXISTS pilot_im_bindings (
  tenant text NOT NULL, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient text NOT NULL, PRIMARY KEY(tenant,user_id), UNIQUE(tenant,recipient)
);
CREATE TABLE IF NOT EXISTS pilot_im_scopes (
  tenant text NOT NULL, user_id int NOT NULL, daemon_id text NOT NULL, session_id text NOT NULL,
  session_row text NOT NULL, generation text NOT NULL, subscription uuid NOT NULL UNIQUE,
  PRIMARY KEY(tenant,user_id,daemon_id,session_id,session_row),
  FOREIGN KEY(tenant,user_id) REFERENCES pilot_im_bindings ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS pilot_im_delivery (
  dedup text PRIMARY KEY, tenant text NOT NULL, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription uuid NOT NULL, target jsonb, link_hash text UNIQUE,
  valid_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL CHECK(state IN ('submitting','failed','delivered','result_unknown')),
  reconciled_at timestamptz
);
CREATE INDEX IF NOT EXISTS pilot_im_delivery_expiry ON pilot_im_delivery(valid_until) WHERE target IS NOT NULL;
`

export class IMRepository {
  constructor(readonly pool:pg.Pool, readonly tenant:string) {
    if (!tenant.trim()) throw Error('tenant required')
  }

  async transaction<T>(user:number, fn:(db:pg.PoolClient)=>Promise<T>):Promise<T> {
    const db=await this.pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(71425,$1)',[user])
      const value=await fn(db)
      await db.query('COMMIT')
      return value
    } catch (error) { await db.query('ROLLBACK'); throw error }
    finally { db.release() }
  }

  // Only a verified provider lookup may settle an uncertain delivery; never resend.
  async reconcile(user:number,key:string,lookup:(key:string)=>Promise<'delivered'|'failed'|null>) {
    return this.transaction(user,async db=>{
      const args=[this.tenant,user,key]
      const where="tenant=$1 AND user_id=$2 AND dedup=$3 AND state='result_unknown'"
      if (!(await db.query('SELECT 1 FROM pilot_im_delivery WHERE '+where+' FOR UPDATE',args)).rowCount) return false
      const result=await lookup(key)
      if (result!=='failed' && result!=='delivered') return false
      await db.query('UPDATE pilot_im_delivery SET state=$4,reconciled_at=clock_timestamp() WHERE '+where,[...args,result])
      return true
    })
  }

  async expire() {
    await this.pool.query('DELETE FROM pilot_im_states WHERE tenant=$1 AND valid_until<=now()',[this.tenant])
    await this.pool.query(`UPDATE pilot_im_delivery SET state='result_unknown'
      WHERE tenant=$1 AND state='submitting' AND created_at<now()-interval '5 minutes'`,[this.tenant])
    // Keep only irreversible replay markers and outcomes after link expiry.
    await this.pool.query(`UPDATE pilot_im_delivery SET target=NULL,link_hash=NULL
      WHERE tenant=$1 AND valid_until<=now() AND target IS NOT NULL`,[this.tenant])
  }
}
