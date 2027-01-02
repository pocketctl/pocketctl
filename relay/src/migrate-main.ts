import {installUsageSyncSchema} from './ingress/usage-sync.js'
import {installDailySchema} from './usage-analytics/daily-schema.js'
import {installMaintenance} from './ops/storage-maintenance-schema.js'
import {installRetiredEventBits} from './shared-source/retired-event-bits.js'
import {assertAppendDirtyPrepared,upgradeEventCapture} from './shared-source/upgrade-event-capture.js'
import {ensurePlatformStatisticsSchema} from './platform-statistics/schema.js'
import pg from 'pg'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {initDB} from './db.js'
import {migrateQueueEventIndex} from './session-message-queue/schema.js'
import {assertUsageCallWriterSchema,projectTokenSQL} from './usage-analytics/schema.js'
import {repairCodexUsageComponents} from './usage-analytics/codex-components.js'
import {assertRelaySharedContract,relaySharedTarget} from './schema-runtime.js'
import {applyRelaySourceCapture,assertRelayCaptureMigrationCompatible} from './shared-source/capture.js'
import {applyRelayTeamSourceCapture} from './shared-source/team-capture.js'
import {applyRelayControlCapture} from './shared-source/control-capture.js'
import {enableSessionColdBodies} from './session-lifecycle/cold-schema.js'
export async function migrateRelay(args=process.argv.slice(2)):Promise<number>{
 if(args.length!==2 || !['apply','upgrade-event-capture'].includes(args[0]) || !args[1] || !process.env.RELAY_MIGRATION_DATABASE_URL){console.error('usage: RELAY_MIGRATION_DATABASE_URL=... migrate-main {apply|upgrade-event-capture} EXPECTED_DATABASE');return 2}
 const pool=new pg.Pool({connectionString:process.env.RELAY_MIGRATION_DATABASE_URL,max:1,options:'-c search_path=public,pg_catalog,shared',application_name:'pocketctl-relay-migrator'})
 try{
  if((await pool.query('SELECT current_database() AS name')).rows[0].name!==args[1])throw Error('migration_database_identity_mismatch')
  if(args[0]==='upgrade-event-capture'){
   await upgradeEventCapture(pool);console.log('relay_event_capture_upgraded');return 0
  }
  await assertRelaySharedContract(pool)
  if(await relaySharedTarget(pool)){
   await assertRelayCaptureMigrationCompatible(pool)
   // Logical backups omit cluster roles. Check the capture owner's actual
   // access before initDB commits DDL, then check again under the capture lock.
   try{await assertAppendDirtyPrepared(pool)}
   catch(e){
    if(!(e instanceof Error) || e.message!=='prepare_memory_event_capture_required')throw e
    console.error('prepare_memory_event_capture_required')
    return 2
   }
  }
  await initDB(pool)
  await migrateQueueEventIndex(pool)
  await assertUsageCallWriterSchema(pool)
  const {rows:[usageStorage]}=await pool.query(
    "SELECT relkind='v' AS records FROM pg_class WHERE oid=to_regclass('public.token_usage_facts')")
  if(usageStorage?.records)await pool.query(projectTokenSQL(true))
  await repairCodexUsageComponents(pool)
  await ensurePlatformStatisticsSchema(pool,process.env,{migrate:true})
  if(await relaySharedTarget(pool)){
   await applyRelaySourceCapture(pool)
   await applyRelayTeamSourceCapture(pool)
   await applyRelayControlCapture(pool)
  }
  if(process.env.RELAY_MIGRATION_ENABLE_COLD_BODIES==='1')await enableSessionColdBodies(pool)
  if(process.env.USAGE_DAILY_MIGRATE==='1')await installDailySchema(pool)
  if(process.env.USAGE_SYNC_MIGRATE==='1')await installUsageSyncSchema(pool)
  if(process.env.NATIVE_RETIREMENT_ENABLED==='1')await installRetiredEventBits(pool)
  if(process.env.USAGE_DAILY_MIGRATE==='1'||process.env.NATIVE_RETIREMENT_ENABLED==='1')await installMaintenance(pool)
  console.log('relay_schema_migrated');return 0
 }catch(e){const code=(e as {code?:string}).code;console.error(code&&/^[A-Z0-9]{5}$/.test(code)?'postgres_'+code:'relay_schema_migration_failed');return 2}finally{await pool.end()}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)process.exitCode=await migrateRelay()
