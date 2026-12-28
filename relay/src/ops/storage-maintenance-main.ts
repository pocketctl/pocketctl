import pg from 'pg'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {compactRetiredPublications,inspectRetiredPublications} from './compact-retired-publications.js'
import {runMaintenance,type Job,type Health,type MaintenancePool} from './storage-maintenance.js'
import {reconcileDaily, pickContinuousDaily} from '../usage-analytics/daily-reconcile.js'

export function options(args:string[],names:string[]){
 const fields=new Map<string,string>()
 for(let i=0;i<args.length;i++){
  const name=args[i]
  if(!names.includes(name)||fields.has(name))throw Error('invalid_argument')
  const value=['--apply','--dry-run','--continuous'].includes(name)?'true':args[++i]
  if(!value||value.startsWith('--'))throw Error('invalid_value')
  fields.set(name,value)
 }
 return fields
}
export function integer(raw:string|undefined,max:number){
 if(!raw||!/^[1-9]\d*$/.test(raw)||Number(raw)>max)throw Error('invalid_number')
 return Number(raw)
}
export function generation(raw?:string){
 if(!raw||!/^[a-zA-Z0-9_-]{1,64}$/.test(raw))throw Error('invalid_generation')
 return raw
}
export async function withDatabase<T>(expected:string|undefined,work:(pool:MaintenancePool)=>Promise<T>){
 const connectionString=process.env.STORAGE_MAINTENANCE_DATABASE_URL
 const role=process.env.STORAGE_MAINTENANCE_ROLE
 if(!expected||!connectionString||!role)throw Error('explicit_database_and_role_required')
 const pool=new pg.Pool({connectionString,max:1,connectionTimeoutMillis:2000,application_name:'pocketctl-storage-maintenance',
  options:'-c search_path=pg_catalog,public -c statement_timeout=3000 -c lock_timeout=100'})
 // Verify each connection, including any replacement following disconnection.
 const acquire=pool.connect.bind(pool)
 async function checked(){
  const db=await acquire()
  try{
   const check=await db.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND current_user=$2
     AND current_database()=$1 AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls`,[expected,role])
   if(check.rowCount!==1)throw Error('unexpected_database_or_role')
   return db
  }catch(error){db.release(true);throw error}
 }
 try{
  return await work({connect:checked})
 }finally{await pool.end()}
}

export async function transaction<T>(pool:MaintenancePool,write:boolean,fn:(c:pg.PoolClient)=>Promise<T>){
 const c=await pool.connect()
 let discard=false
 try{
  await c.query(write?'BEGIN':'BEGIN READ ONLY')
  await c.query("SET LOCAL statement_timeout='2s'; SET LOCAL lock_timeout='100ms'")
  const result=await fn(c)
  await c.query('COMMIT')
  return result
 }catch(e){
  try{await c.query('ROLLBACK')}catch{discard=true}
  throw e
 }finally{c.release(discard)}
}

export async function enqueue(c:pg.PoolClient,kind:Job['job_kind'],scope:string,gen:string,batch:number,cursor:object){
 const result=await c.query(`INSERT INTO public.maintenance_job_progress(job_kind,scope_key,generation,cursor,page_size,cutoff)
   VALUES($1,$2,$3,$4,$5,date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
   ON CONFLICT DO NOTHING RETURNING status`,[kind,scope,gen,cursor,batch])
 if(!result.rowCount)throw Error('generation_exists')
 return result.rows[0]
}

async function readHealth():Promise<Health|undefined>{
 const file=process.env.STORAGE_HEALTH_FILE
 if(!file)return undefined
 try{return JSON.parse(await readFile(file,'utf8'))}catch{return undefined}
}
export async function maintenanceMain([command,...args]:string[]){
 const read=command==='status'||command==='inspect-retired'
 const names:Record<string,string[]>={
   status:[], 'inspect-retired':['--dry-run','--batch'], 'queue-retired':['--apply','--generation','--batch'],
   'run-once':['--apply','--generation','--kind'], pause:['--apply'],resume:['--apply'],
   start:['--apply','--generation','--kind','--scope'],stop:['--apply','--generation','--kind','--scope']
 }
 if(!Object.hasOwn(names,command))throw Error('invalid_action')
 const o=options(args,['--db',...names[command]])
 if(!read&&!o.has('--apply')||command==='inspect-retired'&&!o.has('--dry-run'))throw Error('mode_required')
 const kind=o.get('--kind')
 if(names[command].includes('--kind')&&kind!=='usage'&&kind!=='retirement')throw Error('invalid_job_kind')
 return withDatabase(o.get('--db'),async pool=>{
  if(command==='run-once'){
   const sample=await readHealth()
   return runMaintenance(pool,sample,kind==='usage'?reconcileDaily:async(db,job)=>{
    const step=await compactRetiredPublications(db,job.page_size)
    return {count:step.removed,phase:step.phase,cursor:{scanned:step.scanned,invalid:step.invalid},done:step.done}
   },kind as Job['job_kind'],generation(o.get('--generation')),kind==='usage'?pickContinuousDaily:undefined)
  }
  return transaction(pool,!read,async c=>{
   if(command==='status'){
    const control=(await c.query('SELECT * FROM public.storage_maintenance_control')).rows[0]
    const jobs=(await c.query(`SELECT job_kind,generation,status,phase,cursor,verified_count,attempts,last_error_code,
       page_size,next_run_at FROM public.maintenance_job_progress ORDER BY next_run_at LIMIT 100`)).rows
    return {control,jobs}
   }
   if(command==='inspect-retired')return inspectRetiredPublications(c,integer(o.get('--batch'),128))
   if(command==='queue-retired')return enqueue(c,'retirement','global',generation(o.get('--generation')),integer(o.get('--batch'),128),{})
   if(command==='pause'||command==='resume'){
    await c.query('UPDATE public.storage_maintenance_control SET paused=$1,healthy_since=NULL WHERE singleton',[command==='pause'])
    return {paused:command==='pause'}
   }
   const result=await c.query(`UPDATE public.maintenance_job_progress SET status=$4,
     attempts=CASE WHEN $4='ready' THEN 0 ELSE attempts END
     WHERE job_kind=$1 AND scope_key=$2 AND generation=$3 AND status<>'done' RETURNING status`,
    [kind,o.get('--scope'),generation(o.get('--generation')),command==='start'?'ready':'paused'])
   if(result.rowCount!==1)throw Error('job_unavailable')
   return result.rows[0]
  })
 })
}

export async function cli(run:()=>Promise<unknown>){
 const start=performance.now()
 try{console.log(JSON.stringify({result:await run(),elapsed_ms:Math.round(performance.now()-start)}))}
 catch(e){
  const code=String((e as {code?:string}).code??'')
  const msg=e instanceof Error&&/^[a-z_]+$/.test(e.message)?e.message:'operation_failed'
  console.error(JSON.stringify({error:/^[0-9A-Z]{5}$/.test(code)?code:msg}))
  process.exitCode=2
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
 await cli(()=>maintenanceMain(process.argv.slice(2)))
