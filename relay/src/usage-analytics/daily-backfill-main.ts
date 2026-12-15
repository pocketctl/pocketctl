import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {queueInTransaction} from './history-backfill-main.js'
import {dueDays} from './daily-reconcile.js'
import {assertDailySchema} from './daily-schema.js'
import {options,integer,generation,withDatabase,transaction,enqueue,cli} from '../ops/storage-maintenance-main.js'

export async function dailyBackfill(args:string[]){
 const o=options(args,['--db','--owner','--days','--batch','--dry-run','--apply','--generation','--continuous'])
 const owner=integer(o.get('--owner'),2147483647)
 const days=integer(o.get('--days'),365)
 const batch=integer(o.get('--batch'),128)
 const write=o.has('--apply')
 const continuous=o.has('--continuous')
 if(o.has('--dry-run')===write||continuous&&days!==365)throw Error('invalid_backfill_mode')
 return withDatabase(o.get('--db'),pool=>transaction(pool,write,async c=>{
   await assertDailySchema(c,write)
   const {rows}=await c.query("SELECT date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS cutoff")
   const until=rows[0].cutoff
   // Require the existing transactional invalidation barrier. Never take a
   // SHARE lock on production fact tables as a side effect of this command.
   const seeded=await queueInTransaction(c,owner,days-1,false,write)
   const missing=seeded.missing+seeded.current_day_missing
   const due=await dueDays(c,owner,until,days,batch)
   const summary={hosts:seeded.hosts,days,missing,page_count:due.length,may_have_more:due.length===batch}
   if(!write)return summary
   if(missing)throw Error('history_seed_required')
   const job=await enqueue(c,'usage',String(owner),generation(o.get('--generation')),batch,{days,continuous})
   if(days===365)await c.query('INSERT INTO public.usage_daily_enrollments(owner_user_id) VALUES($1) ON CONFLICT DO NOTHING',[owner])
   return {...summary,...job}
 }))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
 await cli(()=>dailyBackfill(process.argv.slice(2)))
