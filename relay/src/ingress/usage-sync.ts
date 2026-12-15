import { createHash } from 'node:crypto'
import type pg from 'pg'
import { retiredIngressSessions } from './deleted-sessions.js'
import { hasUsageReceipt } from './inbox-repository.js'

export const usageCapability = 'usage_daily_shadow_v1'
const chunkBytes = 16384
const maxBytes = 32 * chunkBytes
const digestPattern = /^[0-9a-f]{64}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// This table is deliberately absent from billing, Team, and published reads.
// Each row is an independent multi-day full replacement, never a delta.
export async function installUsageSyncSchema(db:Pick<pg.Pool,'query'>) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS public.usage_sync_sources(
      owner_user_id int NOT NULL REFERENCES public.users ON DELETE CASCADE,
      daemon_id text NOT NULL, store_id uuid NOT NULL UNIQUE,
      PRIMARY KEY(owner_user_id,daemon_id)
    );
    CREATE TABLE IF NOT EXISTS public.usage_sync_state(
      owner_user_id int NOT NULL, daemon_id text NOT NULL,
      session_row int NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
      source_session text NOT NULL, shard int NOT NULL CHECK(shard BETWEEN 0 AND 15),
      epoch uuid NOT NULL, revision bigint NOT NULL CHECK(revision>0),
      digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
      generation bigint NOT NULL, coverage_seq bigint NOT NULL, cutoff timestamptz NOT NULL,
      cells jsonb NOT NULL CHECK(jsonb_typeof(cells)='array'),
      conflicted boolean NOT NULL DEFAULT false,
      PRIMARY KEY(owner_user_id,daemon_id,source_session,shard),
      FOREIGN KEY(owner_user_id,daemon_id) REFERENCES public.usage_sync_sources ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS usage_sync_session ON public.usage_sync_state(source_session,owner_user_id);
    CREATE INDEX IF NOT EXISTS usage_sync_row ON public.usage_sync_state(session_row);
    CREATE OR REPLACE FUNCTION public.clear_usage_shadow() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
      BEGIN
        IF TG_TABLE_NAME='session_usage_revocations' THEN
          PERFORM pg_advisory_xact_lock(hashtextextended('usage-sync:'||NEW.source_session,0));
          DELETE FROM public.usage_sync_state WHERE source_session=NEW.source_session
            AND NEW.scope_owner IN (0,owner_user_id);
        ELSE
          DELETE FROM public.usage_sync_state WHERE session_row=OLD.id;
        END IF;
        RETURN NEW;
      END $$;
    REVOKE ALL ON FUNCTION public.clear_usage_shadow() FROM PUBLIC;
    DROP TRIGGER IF EXISTS usage_sync_revoke ON public.session_usage_revocations;
    CREATE TRIGGER usage_sync_revoke AFTER INSERT OR UPDATE OF scope_owner,source_session
      ON public.session_usage_revocations FOR EACH ROW EXECUTE FUNCTION public.clear_usage_shadow();
    DROP TRIGGER IF EXISTS usage_sync_rebind ON public.sessions;
    CREATE TRIGGER usage_sync_rebind AFTER UPDATE OF session_id,daemon_id,user_id,content_state ON public.sessions
      FOR EACH ROW WHEN (OLD.session_id IS DISTINCT FROM NEW.session_id OR OLD.daemon_id IS DISTINCT FROM NEW.daemon_id
        OR OLD.user_id IS DISTINCT FROM NEW.user_id OR NEW.content_state IN ('deleting','deleted'))
      EXECUTE FUNCTION public.clear_usage_shadow();
  `)
}

interface Source {
  userId:number
  daemonId:string
  registrationId:string
  tokenJti:string
  store:string
}

function exactKeys(value:Record<string,unknown>,keys:string[]) {
  return Object.keys(value).every(key=>keys.includes(key))
}
function integer(x:unknown,min=0):x is number {
  return Number.isSafeInteger(x) && Number(x)>=min
}
function text(x:unknown,max:number):x is string {
  return typeof x==='string' && x.length>0 && x.length<=max && !/[\u0000-\u001f]/.test(x)
}
type Snapshot = {version:1;session:string;shard:number;revision:number;generation:number;seq:number;cutoff:string;cells:Record<string,unknown>[]}
function validateSnapshot(s:Snapshot) {
  if (!s || !exactKeys(s,['version','session','shard','revision','generation','seq','cutoff','cells']) ||
      s.version!==1 || !text(s.session,64) || !integer(s.shard) || s.shard>=16 || !integer(s.revision,1) ||
      !integer(s.generation,1) || !integer(s.seq,1) || !text(s.cutoff,40) || !s.cutoff.endsWith('Z') ||
      !(Date.parse(s.cutoff)>=946684800000 && Date.parse(s.cutoff)<=Date.now()+300000) ||
      !Array.isArray(s.cells) || s.cells.length<1 || s.cells.length>2048) throw Error('usage_snapshot_invalid')
  const seen = new Set<string>()
  for (const c of s.cells) {
    if (!c || !text(c.day,10) || !/^\d{4}-\d{2}-\d{2}$/.test(c.day) ||
        new Date(c.day).toISOString().slice(0,10)!==c.day || c.day<'2000-01-01' ||
        Date.parse(c.day)>Date.parse(s.cutoff)+300000 || !text(c.runtime,100)) throw Error('usage_day_invalid')
    const common = ['day','runtime','kind','input','output','read','create','total','success','failure','unknown','executions']
    const dimensions=['day','runtime','kind','model','quality','class','tool','server','skill_key','skill_name']
    const key=JSON.stringify(dimensions.map(k=>c[k]))
    if (seen.has(key)) throw Error('usage_duplicate_cell')
    seen.add(key)
    const amounts=['input','output','read','create','total'].map(k=>{
      const n=c[k]
      if (typeof n!=='string'||!/^(0|[1-9]\d{0,18})$/.test(n)||BigInt(n)>9223372036854775807n) throw Error('usage_amount_invalid')
      return BigInt(n)
    })
    if (!integer(c.success)||!integer(c.failure)||!integer(c.unknown)||!integer(c.executions)) throw Error('usage_count_invalid')
    const calls=c.success+c.failure+c.unknown
    if (c.kind==='token') {
      if (!exactKeys(c,[...common,'quality','model','requests','missing_request']) || calls || c.executions ||
          (c.model!==undefined && !text(c.model,200)) || (c.missing_request!==undefined && c.missing_request!==true) ||
          (c.requests!==undefined && (!Array.isArray(c.requests)||!c.requests.every(r=>typeof r==='string'&&digestPattern.test(r))||
            new Set(c.requests).size!==c.requests.length)) ||
          (!c.missing_request && !(Array.isArray(c.requests)&&c.requests.length))) throw Error('usage_token_invalid')
      const sum=amounts[0]+amounts[1]+amounts[2]+amounts[3]
      if (c.quality==='normalized'?sum!==amounts[4]:c.quality!=='reported_only'||sum!==0n||c.requests!==undefined)
        throw Error('usage_quality_invalid')
    } else if (c.kind==='tool') {
      if (!exactKeys(c,[...common,'class','tool','server']) || amounts.some(Boolean) || c.executions || !calls ||
          !['mcp','builtin','unknown'].includes(String(c.class)) || typeof c.class!=='string' ||
          (c.tool!==undefined&&!text(c.tool,500)) || (c.class==='mcp'?!text(c.server,200):c.server!==undefined))
        throw Error('usage_tool_invalid')
    } else if (c.kind!=='skill'||!exactKeys(c,[...common,'skill_key','skill_name'])||amounts.some(Boolean)||calls||
        !c.executions||!text(c.skill_key,200)||!text(c.skill_name,500)) throw Error('usage_skill_invalid')
  }
}

export async function negotiateUsageSync(pool:pg.Pool, source:Source, capabilities:unknown,
  allowlist=process.env.RELAY_USAGE_SYNC_SHADOW_DAEMONS) {
  if (!allowlist?.split(',').map(x=>x.trim()).includes(source.daemonId) ||
      !Array.isArray(capabilities)||!capabilities.includes(usageCapability)||
      !source.tokenJti||!source.userId||!text(source.store,36)||!uuidPattern.test(source.store)) return
  // The server registration is the writer epoch. Store UUID is only a
  // continuity check, never a selector for the owner or original daemon.
  const result=await pool.query(`SELECT 1 FROM public.daemons d
    WHERE d.daemon_id=$1 AND d.user_id=$2 AND d.registration_id=$3 AND d.active_token_jti=$4 AND d.status='online'
      AND NOT EXISTS (
        SELECT FROM unnest(ARRAY['public.usage_sync_sources','public.usage_sync_state']) tbl
        WHERE NOT has_table_privilege(current_user,tbl,'SELECT') OR NOT has_table_privilege(current_user,tbl,'INSERT')
          OR NOT has_table_privilege(current_user,tbl,'UPDATE')
      )
      AND NOT EXISTS(SELECT 1 FROM public.usage_sync_sources
        WHERE (owner_user_id=$2 AND daemon_id=$1 AND store_id<>$5)
           OR (store_id=$5 AND (owner_user_id<>$2 OR daemon_id<>$1)))`,
    [source.daemonId,source.userId,source.registrationId,source.tokenJti,source.store])
  if (result.rowCount===1) return new UsageSync(pool,source)
}

interface PartialBatch { digest:string; bytes:number; count:number; parts:Buffer[]; expires:number }
export class UsageSync {
  private partial?:PartialBatch
  private busy=false
  private expiry?:ReturnType<typeof setTimeout>
  private discard() {
    if (this.expiry) clearTimeout(this.expiry)
    this.expiry=undefined
    this.partial=undefined
  }
  constructor(private readonly pool:pg.Pool,private readonly source:Source) {}
  async receive(frame:Record<string,unknown>) {
    if (this.busy || frame.type!=='usage_sync_chunk' || frame.epoch!==this.source.registrationId ||
        !exactKeys(frame,['type','epoch','digest','bytes','count','index','data']) ||
        typeof frame.digest!=='string' || !digestPattern.test(frame.digest) || !integer(frame.bytes,1) ||
        frame.bytes>maxBytes || frame.count!==Math.ceil(frame.bytes/chunkBytes) || !integer(frame.count,1) ||
        !integer(frame.index) || frame.index>=frame.count || !text(frame.data,21848)) return
    if (frame.index===0) {
      this.discard()
      this.partial={digest:frame.digest,bytes:frame.bytes,count:frame.count,parts:[],expires:Date.now()+30000}
      if (frame.count>1) {
        this.expiry=setTimeout(()=>this.discard(),30000)
        this.expiry.unref()
      }
    }
    const p=this.partial
    if (!p || p.expires<Date.now() || p.digest!==frame.digest || p.bytes!==frame.bytes ||
        p.count!==frame.count || frame.index!==p.parts.length) {this.discard();return}
    const data=Buffer.from(frame.data,'base64')
    if (data.length!==Math.min(chunkBytes,p.bytes-frame.index*chunkBytes)||data.toString('base64')!==frame.data) return
    p.parts.push(data)
    if (p.parts.length!==p.count) return
    this.discard()
    const raw=Buffer.concat(p.parts)
    if (createHash('sha256').update(raw).digest('hex')!==p.digest) return
    const snapshot:Snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
    validateSnapshot(snapshot)
    this.busy=true
    try { return await this.apply(snapshot,p.digest) }
    finally { this.busy=false }
  }

  private async apply(s:Snapshot,digest:string) {
    const {userId,daemonId,registrationId,tokenJti,store}=this.source
    const db=await this.pool.connect()
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout='100ms'; SET LOCAL statement_timeout='1s'")
      // Same token-revocation namespace/ordering as activateDaemonRegistration.
      await db.query('SELECT pg_advisory_xact_lock_shared(1885566060,hashtext($1))',[tokenJti])
      const valid=await db.query(`SELECT 1 FROM public.daemons WHERE daemon_id=$1 AND user_id=$2 AND
        registration_id=$3 AND active_token_jti=$4 AND status='online'
        AND NOT EXISTS(SELECT 1 FROM public.revoked_tokens WHERE jti=$4) FOR SHARE`,[daemonId,userId,registrationId,tokenJti])
      if (!valid.rowCount) throw Error('usage_epoch_revoked')
      if ((await retiredIngressSessions(db,[s.session])).size) throw Error('usage_deleted')
      const session=await db.query(`SELECT id FROM public.sessions WHERE session_id=$1 AND user_id=$2
        AND daemon_id=$3 AND content_state NOT IN ('deleting','deleted') FOR SHARE`,[s.session,userId,daemonId])
      if (!session.rowCount) throw Error('usage_wrong_owner')
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('usage-sync:'||$1,0))",[s.session])
      const authority=await db.query(`SELECT 1 WHERE NOT public.session_usage_revoked($1,$2)
        AND public.native_session_authority($2,$1,$3) @> jsonb_build_object(
          'state','current','sessionId',$2::text,'originSessionId',$2::text)`,[userId,s.session,daemonId])
      if (!authority.rowCount) throw Error('usage_revoked')
      await db.query('INSERT INTO public.usage_sync_sources VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[userId,daemonId,store])
      if (!(await db.query(`SELECT 1 FROM public.usage_sync_sources WHERE owner_user_id=$1
        AND daemon_id=$2 AND store_id=$3 FOR SHARE`,[userId,daemonId,store])).rowCount) throw Error('usage_baseline_required')
      const key=[userId,daemonId,s.session,s.shard]
      const where='owner_user_id=$1 AND daemon_id=$2 AND source_session=$3 AND shard=$4'
      const prior=(await db.query(`SELECT revision,digest,conflicted,generation,coverage_seq FROM public.usage_sync_state WHERE ${where} FOR UPDATE`,key)).rows[0]
      if (prior?.conflicted) throw Error('usage_conflict')
      if (prior && Number(prior.revision)===s.revision && prior.digest!==digest) {
        await db.query(`UPDATE public.usage_sync_state SET conflicted=true WHERE ${where}`,key)
        await db.query('COMMIT')
        return
      }
      let revision=s.revision
      if (prior && Number(prior.revision)>=revision) {
        revision=Number(prior.revision)
        digest=prior.digest
      } else {
        if (prior && (Number(prior.generation)>s.generation ||
            (Number(prior.generation)===s.generation && Number(prior.coverage_seq)>=s.seq)))
          throw Error('usage_coverage_regression')
        if (!await hasUsageReceipt(db,userId,daemonId,s.session,s.generation,s.seq)) throw Error('usage_receipt_required')
        await db.query(`INSERT INTO public.usage_sync_state(owner_user_id,daemon_id,source_session,shard,
          session_row,epoch,revision,digest,generation,coverage_seq,cutoff,cells)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
          ON CONFLICT(owner_user_id,daemon_id,source_session,shard) DO UPDATE SET
          session_row=excluded.session_row,epoch=excluded.epoch,revision=excluded.revision,digest=excluded.digest,
          generation=excluded.generation,coverage_seq=excluded.coverage_seq,cutoff=excluded.cutoff,cells=excluded.cells`,
          [...key,session.rows[0].id,registrationId,revision,digest,s.generation,s.seq,s.cutoff,JSON.stringify(s.cells)])
      }
      await db.query('COMMIT')
      return {type:'usage_sync_ack',epoch:registrationId,session:s.session,shard:s.shard,revision,digest}
    } catch (e) {
      await db.query('ROLLBACK').catch(()=>{})
      throw e
    } finally {db.release()}
  }
}
