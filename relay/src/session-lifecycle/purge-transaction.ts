import type pg from 'pg'

class PurgeBudgetExpired extends Error {
  readonly code='57014'
  constructor(){super('purge transaction deadline exceeded')}
}

// PG13 statement_timeout restarts on every statement. Derive each cap from
// one monotonic transaction deadline so even a long series of short statements yields.
export async function purgeTransaction<T>(pool:pg.Pool,work:(db:pg.PoolClient,remainingMs:()=>number)=>Promise<T>):Promise<T>{
  const client=await pool.connect()
  let broken=false
  try{
    await client.query('BEGIN')
    const deadline=performance.now()+2_000
    const remaining=()=>Math.floor(deadline-performance.now())
    await client.query("SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1s'")
    const db=Object.create(client) as pg.PoolClient
    db.query=(async (sql:string,params?:unknown[])=>{
      if(!/^\s*(ROLLBACK TO|RELEASE SAVEPOINT)/i.test(sql)){
        const ms=Math.min(1_000,remaining())
        if(ms<1)throw new PurgeBudgetExpired()
        // Respect a smaller optional-subtask limit set by the caller.
        if(ms<1_000)await client.query(`SELECT set_config('statement_timeout',
          least(NULLIF((extract(epoch FROM current_setting('statement_timeout')::interval)*1000)::int,0),$1::int)::text,true)`,[ms])
      }
      return client.query(sql,params)
    }) as typeof db.query
    const result=await work(db,remaining)
    const commitMs=Math.min(1_000,remaining())
    if(commitMs<1)throw new PurgeBudgetExpired()
    await client.query("SELECT set_config('statement_timeout',$1,true)",[String(commitMs)])
    await client.query('COMMIT')
    return result
  }catch(error){
    try{await client.query('ROLLBACK')}catch{broken=true}
    throw error
  }finally{client.release(broken)}
}

export async function acquirePurgePage(db:pg.PoolClient):Promise<boolean>{
  return (await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('session-lifecycle:purge-page',0)) AS held")).rows[0].held
}
