import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'
import {cli,integer,options,transaction,withDatabase} from '../ops/storage-maintenance-main.js'
import {guardedRecordStep} from './record-migration.js'

// The switch needs the schema owner. Reuse the checked connection (explicit
// database and non-superuser role) without promoting the maintenance worker.
export async function migrateUsageRecords(argv:string[]) {
  const [action,...args]=argv
  const paged=action==='copy'||action==='clean'
  const read=action==='status'
  if (!read&&!paged&&action!=='prepare'&&action!=='switch') throw Error('invalid_record_action')
  const flags=options(args,['--db',...(read?[]:['--apply']),...(paged?['--batch','--pages']:[])])
  if (!read&&!flags.has('--apply')) throw Error('apply_required')
  const batch=integer(flags.get('--batch')??'64',128)
  const pages=integer(flags.get('--pages')??'1',100000)
  return withDatabase(flags.get('--db'),async pool=>{
    if (read) return transaction(pool,false,async db=>{
      const status=await db.query(`SELECT to_regclass('usage_records.progress') IS NOT NULL AS installed,
        (SELECT allowed FROM public.storage_maintenance_health) AS allowed`)
      const jobs=status.rows[0].installed?await db.query(`
        SELECT relation,phase,copied,verified,removed FROM usage_records.progress ORDER BY relation`):undefined
      return {...status.rows[0],relations:jobs?.rows??[]}
    })
    let count=0
    for (let i=0;i<pages;i++) {
      const step=await transaction(pool,true,db=>guardedRecordStep(db,action,batch))
      if (!step) return {action,completed:true}
      if ('count' in step) count+=step.count
      if (!('relation' in step) || !step.relation || i===pages-1)
        return {action,phase:step.phase,pages:i+1,count}
      // Release the connection and the shared maintenance slot between pages.
      await wait(200)
    }
  })
}

if (process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  await cli(()=>migrateUsageRecords(process.argv.slice(2)))
