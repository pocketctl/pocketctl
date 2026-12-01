import {loadSourceArchiveConfig} from '../config.js'
import {createMemoryPool} from '../db.js'
import {reviewDialogueGap} from './review-dialogue-gap.js'

const [action,installationId,session,turn,generation,members,...extra]=process.argv.slice(2)
const usage='dialogue:review plan INSTALL SESSION TURN GENERATION | apply INSTALL SESSION TURN GENERATION VERIFIED_MEMBERS_HASH'
if(action==='--help'){
  console.log(usage+' (uses MEMORY_DATABASE_URL)')
}else if(!['plan','apply'].includes(action)||!generation||extra.length||(action==='apply')!==(members!==undefined)||!process.env.MEMORY_DATABASE_URL){
  console.error(usage+' (requires MEMORY_DATABASE_URL)')
  process.exitCode=2
}else{
  const pool=createMemoryPool({databaseUrl:process.env.MEMORY_DATABASE_URL,databaseNamespace:'memory',dbPoolMax:2,sourceArchive:loadSourceArchiveConfig()})
  try {
    const result=await reviewDialogueGap(pool,{installationId,session,turn,generation},members)
    console.log(JSON.stringify(result))
    if(result.state!=='verified'&&result.state!=='queued') process.exitCode=1
  } finally { await pool.end() }
}
