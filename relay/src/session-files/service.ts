import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { lockSessionMaterializationFence, lockTokenRevocationFence } from '../db.js'
import { FileError, MiB, digest, inspectContent, validateFile, validKey } from './content.js'

export interface ObjectStore {
  put(key: string, body: Buffer): Promise<void>
  get(key: string): Promise<Buffer>
  delete(key: string): Promise<void>
}
export interface FileHost {
  userId: number
  daemonId: string
  registrationId: string
  tokenJti: string
}
interface Limits {
  sessionCount: number
  sessionBytes: number
  userBytes: number
  dailyBytes: number
}
interface Result {
  state: string
  reason?: string
  uploadId?: string
}
type DB = Pick<pg.PoolClient, 'query'>
const limits: Limits = { sessionCount: 50, sessionBytes: 20 * MiB, userBytes: 100 * MiB, dailyBytes: 100 * MiB }
const day = `(transaction_timestamp() AT TIME ZONE 'Asia/Shanghai')::date`
const active = `s.user_id=$1 AND s.session_id=$2 AND s.archived_at IS NULL AND s.content_state<>'deleting'
  AND s.agent_type IN ('codex','codex-desktop') AND s.source IN ('daemon','terminal','observer')
  AND public.native_session_authority(s.session_id,s.user_id,s.daemon_id)->>'state'='current'
  AND NOT EXISTS(SELECT FROM deleted_sessions WHERE session_id=s.session_id)
  AND NOT EXISTS(SELECT FROM collaboration_session_agent_bindings WHERE native_session_id=s.session_id)`
const retryable =
  `f.state='failed' AND f.reason IN ('daily_limit','integrity','timeout','network') AND s.sync_stopped_at IS NULL
  AND (f.reason<>'daily_limit' OR (f.updated_at AT TIME ZONE 'Asia/Shanghai')::date<` +
  day +
  `)`
const id = `owner_id=$1 AND session_id=$2 AND file_id=$3`
const notFound = (): never => {
  throw new FileError()
}
const stale = (): never => {
  throw new FileError('stale', 409)
}
export class SessionFiles {
  constructor(
    private pool: pg.Pool,
    private store: ObjectStore,
    private changed: (owner: number, sid: string, fileId: string) => void,
    private cap = limits,
    private check: typeof inspectContent = inspectContent,
  ) {}

  private async transaction<T>(host: FileHost, sid: string, run: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect()
    try {
      await db.query("BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'")
      await lockTokenRevocationFence(db, host.tokenJti)
      await lockSessionMaterializationFence(db, sid)
      const ok = await db.query(
        `SELECT 1 FROM sessions s JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
        WHERE ` +
          active +
          ` AND s.daemon_id=$3 AND s.sync_stopped_at IS NULL
          AND d.registration_id=$4 AND d.active_token_jti=$5 AND d.status='online'
          AND NOT EXISTS(SELECT FROM revoked_tokens WHERE jti=$5)
          FOR SHARE OF d FOR UPDATE OF s`,
        [host.userId, sid, host.daemonId, host.registrationId, host.tokenJti],
      )
      if (!ok.rowCount) notFound()
      await db.query('SELECT pg_advisory_xact_lock(1380340044,$1)', [host.userId])
      const result = await run(db)
      await db.query('COMMIT')
      return result
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      db.release()
    }
  }

  private async quota(db: DB, user: number, amount: number, except?: string) {
    const row = (
      await db.query(
        `SELECT
      COALESCE((SELECT bytes FROM session_file_daily WHERE owner_id=$1 AND day=` +
          day +
          `),0) AS used,
      COALESCE(sum(size),0) AS reserved,count(*) AS count FROM session_file_uploads
      WHERE owner_id=$1 AND expires_at>now() AND state<>'committed' AND upload_id IS DISTINCT FROM $2`,
        [user, except ?? null],
      )
    ).rows[0]
    if (!except && Number(row.count) >= 2) throw new FileError('busy', 429)
    return Number(row.used) + Number(row.reserved) + amount <= this.cap.dailyBytes
  }

  async reserve(host: FileHost, sid: string, input: unknown): Promise<Result> {
    const f = validateFile(input),
      user = host.userId,
      key = [user, sid, f.fileId]
    const result = await this.transaction(host, sid, async (db) => {
      const revoked = await db.query(
        `SELECT 1 FROM session_file_revocations WHERE owner_id=$1 AND session_id=$2 AND revoked_at>=$3`,
        [user, sid, new Date(f.generatedAt)],
      )
      if (revoked.rowCount) stale()
      const old = (await db.query('SELECT * FROM session_files WHERE ' + id + ' FOR UPDATE', key)).rows[0]
      if (old && Number(old.generation) > f.generation) stale()
      if (old && Number(old.generation) === f.generation) {
        if (old.state === 'removed') return { state: 'removed' }
        if (
          old.daemon_id !== host.daemonId ||
          old.name !== f.name ||
          old.turn_id !== f.turnId ||
          (old.attempt_hash && old.attempt_hash !== f.sha256 && !f.failure)
        )
          stale()
        if (f.failure && old.state === 'ready') stale()
        if (old.state === 'ready') return { state: 'ready' }
        const current = (
          await db.query(
            `SELECT upload_id FROM session_file_uploads WHERE ` + id + ` AND generation=$4 AND expires_at>now()`,
            [...key, f.generation],
          )
        ).rows[0]
        if (current && !f.failure) return { state: 'uploading', uploadId: current.upload_id }
      }
      if (
        !old &&
        (
          await db.query(`SELECT 1 FROM session_files WHERE owner_id=$1 AND session_id=$2 OFFSET 4095 LIMIT 1`, [
            user,
            sid,
          ])
        ).rowCount
      )
        throw new FileError('index_full', 429)
      if ((await db.query('SELECT 1 FROM session_file_deletions OFFSET 9999 LIMIT 1')).rowCount)
        throw new FileError('busy', 503)
      await db.query('DELETE FROM session_file_uploads WHERE ' + id, key)
      const unchanged = old?.object_key && f.sha256 === old.content_hash && old.format === f.format
      // A ready row must already have an object. An INSERT ... ON CONFLICT
      // would check the empty proposed row before applying the update.
      if (unchanged) {
        await db.query(
          `UPDATE session_files SET generation=$4,turn_id=$5,path_hashes=$6,state='ready',reason=NULL,
          attempt_hash=content_hash,revision=revision+1,updated_at=now() WHERE ` + id,
          [...key, f.generation, f.turnId, f.pathHashes],
        )
        return { state: 'ready' }
      }
      const reason = f.failure ?? (!(await this.quota(db, user, f.size)) ? 'daily_limit' : null)
      const state = reason ? 'failed' : 'uploading'
      await db.query(
        `INSERT INTO session_files(owner_id,session_id,file_id,daemon_id,generation,turn_id,name,format,path_hashes,state,reason,attempt_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(owner_id,session_id,file_id) DO UPDATE SET generation=$5,daemon_id=$4,turn_id=$6,name=$7,format=$8,
          path_hashes=$9,state=$10,reason=$11,attempt_hash=$12,revision=session_files.revision+1,updated_at=now()`,
        [...key, host.daemonId, f.generation, f.turnId, f.name, f.format, f.pathHashes, state, reason, f.sha256],
      )
      if (state !== 'uploading') return { state, reason: reason ?? undefined }
      const uploadId = randomUUID()
      await db.query(
        `INSERT INTO session_file_uploads(owner_id,session_id,file_id,daemon_id,generation,sha256,size,upload_id,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'uploading')`,
        [...key, host.daemonId, f.generation, f.sha256, f.size, uploadId],
      )
      return { state, uploadId }
    })
    this.changed(user, sid, f.fileId)
    return result
  }

  private async ticket(host: FileHost, uploadId: string) {
    const result = await this.pool.query(
      `SELECT u.*,f.format FROM session_file_uploads u JOIN session_files f USING(owner_id,session_id,file_id,generation)
      WHERE u.upload_id=$1 AND u.owner_id=$2 AND u.daemon_id=$3 AND u.expires_at>now()`,
      [uploadId, host.userId, host.daemonId],
    )
    return result.rows[0] ?? notFound()
  }

  async fail(host: FileHost, uploadId: string, reason = 'network') {
    const { rows } = await this.pool.query(
      `WITH gone AS (
      DELETE FROM session_file_uploads WHERE upload_id=$1 AND owner_id=$2 AND daemon_id=$3 AND state<>'committed' RETURNING *)
      UPDATE session_files f SET state='failed',reason=$4,updated_at=now(),revision=revision+1 FROM gone g
      WHERE (f.owner_id,f.session_id,f.file_id,f.generation)=(g.owner_id,g.session_id,g.file_id,g.generation) AND f.state='uploading'
      RETURNING f.session_id,f.file_id`,
      [uploadId, host.userId, host.daemonId, reason],
    )
    if (rows[0]) this.changed(host.userId, rows[0].session_id, rows[0].file_id)
  }

  async upload(host: FileHost, uploadId: string, body: Buffer) {
    const u = await this.ticket(host, uploadId)
    if (['committed', 'staged'].includes(u.state)) {
      if (digest(body) !== u.sha256) stale()
      return
    }
    const key = randomUUID()
    await this.transaction(host, u.session_id, async (db) => {
      const claim = await db.query(
        `UPDATE session_file_uploads SET state='receiving',object_key=$2
        WHERE upload_id=$1 AND state='uploading' AND expires_at>now()`,
        [uploadId, key],
      )
      if (!claim.rowCount) stale()
    })
    try {
      const safe = await this.check(u, body)
      await this.store.put(key, safe)
      const result = await this.pool.query(
        `UPDATE session_file_uploads SET state='staged',stored_bytes=$2,stored_hash=$3
        WHERE upload_id=$1 AND state='receiving' AND expires_at>now()`,
        [uploadId, safe.length, digest(safe)],
      )
      if (!result.rowCount) stale()
    } catch (e) {
      await this.fail(host, uploadId, e instanceof FileError ? e.code : 'network')
      // An archive may have drained its outbox before an in-flight PUT finished.
      await this.pool.query(
        `INSERT INTO session_file_deletions(object_key) VALUES($1)
        ON CONFLICT(object_key) DO UPDATE SET revision=session_file_deletions.revision+1,next_at=now()`,
        [key],
      )
      throw e
    }
  }

  private async makeRoom(db: DB, user: number, sid: string, fid: string, bytes: number, old: number) {
    const victims: { session_id: string; file_id: string }[] = []
    for (const scope of [sid, '']) {
      const used = (
        await db.query('SELECT * FROM session_file_usage WHERE owner_id=$1 AND scope=$2', [user, scope])
      ).rows[0]
      let extra = Number(used?.bytes ?? 0) - old + bytes - (scope ? this.cap.sessionBytes : this.cap.userBytes)
      let count = scope ? Number(used?.count ?? 0) + (old ? 0 : 1) - this.cap.sessionCount : 0
      while (extra > 0 || count > 0) {
        const rows = (
          await db.query(
            `SELECT session_id,file_id,bytes FROM session_files WHERE owner_id=$1
          AND object_key IS NOT NULL AND (session_id,file_id)<>($2,$3)` +
              (scope ? ' AND session_id=$2' : '') +
              ' ORDER BY committed_at,file_id,session_id LIMIT 64 FOR UPDATE',
            [user, sid, fid],
          )
        ).rows
        if (!rows.length) throw new FileError('too_large', 422)
        for (const row of rows) {
          if (extra <= 0 && count <= 0) break
          const victim = [user, row.session_id, row.file_id]
          if (victims.length >= 1024) throw new FileError('busy', 503)
          // A staged replacement remains valid. Only its older pointer is evicted.
          await db.query(
            `UPDATE session_files SET object_key=NULL,bytes=0,stored_hash=NULL,content_hash=NULL,
            state=CASE WHEN state='uploading' THEN state ELSE 'removed' END,reason=NULL,revision=revision+1,updated_at=now()
            WHERE ` + id,
            victim,
          )
          victims.push(row)
          extra -= Number(row.bytes)
          count--
        }
      }
    }
    return victims
  }

  async commit(host: FileHost, uploadId: string): Promise<Result> {
    const u = await this.ticket(host, uploadId)
    if (u.state === 'committed') return { state: 'ready' }
    if (u.state !== 'staged') stale()
    const stored = await this.store.get(u.object_key)
    if (!stored || digest(stored) !== u.stored_hash) {
      await this.fail(host, uploadId, 'integrity')
      throw new FileError('integrity', 422)
    }
    const user = host.userId,
      sid = u.session_id,
      key = [user, sid, u.file_id]
    const victims = await this.transaction(host, sid, async (db) => {
      const file = (await db.query('SELECT * FROM session_files WHERE ' + id + ' FOR UPDATE', key)).rows[0]
      const t = (
        await db.query('SELECT * FROM session_file_uploads WHERE upload_id=$1 AND expires_at>now() FOR UPDATE', [
          uploadId,
        ])
      ).rows[0]
      if (!t || t.generation !== file?.generation) stale()
      if (t.state === 'committed') return []
      if (t.state !== 'staged' || t.object_key !== u.object_key) stale()
      if (!(await this.quota(db, user, u.size, uploadId))) throw new FileError('daily_limit', 429)
      const removed = await this.makeRoom(db, user, sid, u.file_id, u.stored_bytes, file.bytes)
      await db.query(
        `UPDATE session_files SET state='ready',reason=NULL,object_key=$4,bytes=$5,content_hash=$6,
        stored_hash=$7,committed_at=clock_timestamp(),updated_at=now(),revision=revision+1 WHERE ` + id,
        [...key, u.object_key, u.stored_bytes, u.sha256, u.stored_hash],
      )
      await db.query("UPDATE session_file_uploads SET state='committed',object_key=NULL WHERE upload_id=$1", [
        uploadId,
      ])
      await db.query(
        `WITH expired AS (
          DELETE FROM session_file_daily WHERE owner_id=$1 AND day<=` +
          day +
          `-30
        ) INSERT INTO session_file_daily(owner_id,day,bytes) VALUES($1,` +
          day +
          `,$2)
        ON CONFLICT(owner_id,day) DO UPDATE SET bytes=session_file_daily.bytes+$2`,
        [user, u.size],
      )
      return removed
    }).catch(async (e) => {
      if (e instanceof FileError && e.code === 'daily_limit') await this.fail(host, uploadId, e.code)
      throw e
    })
    for (const v of victims) this.changed(user, v.session_id, v.file_id)
    this.changed(user, sid, u.file_id)
    return { state: 'ready' }
  }

  async resolve(user: number, sid: string, ids?: string[]) {
    const result = await this.pool.query(
      `SELECT f.file_id AS "fileId",f.generation::float8 AS generation,f.turn_id AS "turnId",
      (` +
        retryable +
        `) AS "canRetry",f.name,f.format,f.path_hashes AS "pathHashes",f.state,f.reason,f.bytes AS size,f.revision::float8 AS revision,
      f.committed_at AS "uploadedAt" FROM sessions s JOIN session_files f ON f.session_id=s.session_id AND f.owner_id=s.user_id
      WHERE ` +
        active +
        ` AND ($3::text[] IS NULL OR f.file_id=ANY($3::text[]))
      ORDER BY (f.state='ready') DESC,(f.state='uploading') DESC,(f.state='removed'),f.updated_at DESC,f.file_id LIMIT 256`,
      [user, sid, ids ?? null],
    )
    return result.rows.map((r) => ({
      ...r,
      ...(r.state === 'ready'
        ? { previewUrl: `/api/v1/sessions/` + encodeURIComponent(sid) + '/files/' + r.fileId + '/preview' }
        : {}),
    }))
  }

  async preview(user: number, sid: string, fid: string) {
    if (!validKey(fid)) notFound()
    const sql =
      `SELECT f.object_key,f.stored_hash,f.format,f.bytes FROM sessions s JOIN session_files f
      ON f.session_id=s.session_id AND f.owner_id=s.user_id WHERE ` +
      active +
      ` AND f.file_id=$3 AND f.state='ready'`
    const row = (await this.pool.query(sql, [user, sid, fid])).rows[0] ?? notFound()
    const body = await this.store.get(row.object_key)
    if (
      !body ||
      body.length !== row.bytes ||
      digest(body) !== row.stored_hash ||
      (await this.pool.query(sql, [user, sid, fid])).rows[0]?.object_key !== row.object_key
    )
      notFound()
    return { format: row.format as keyof typeof import('./content.js').types, body }
  }

  async retry(user: number, sid: string, fid: string, generation: number) {
    const row = (
      await this.pool.query(
        `SELECT f.daemon_id FROM sessions s JOIN session_files f ON f.session_id=s.session_id AND f.owner_id=s.user_id
      WHERE ` +
          active +
          ` AND f.file_id=$3 AND f.generation=$4 AND ` +
          retryable,
        [user, sid, fid, generation],
      )
    ).rows[0]
    return row?.daemon_id ?? notFound()
  }

  async cleanup() {
    const expired = await this.pool.query(`WITH gone AS (DELETE FROM session_file_uploads WHERE upload_id IN
      (SELECT upload_id FROM session_file_uploads WHERE expires_at<=now() ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)
      RETURNING *) UPDATE session_files f SET state='failed',reason='network',revision=revision+1,updated_at=now()
      FROM gone g WHERE (f.owner_id,f.session_id,f.file_id,f.generation)=(g.owner_id,g.session_id,g.file_id,g.generation)
      AND f.state='uploading' RETURNING f.owner_id,f.session_id,f.file_id`)
    for (const r of expired.rows) this.changed(r.owner_id, r.session_id, r.file_id)
    const due = await this.pool
      .query(`UPDATE session_file_deletions SET next_at=now()+interval '2 min' WHERE object_key IN
      (SELECT object_key FROM session_file_deletions WHERE next_at<=now() ORDER BY next_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING object_key,revision`)
    for (const { object_key: k, revision } of due.rows) {
      try {
        await this.store.delete(k)
        await this.pool.query('DELETE FROM session_file_deletions WHERE object_key=$1 AND revision=$2', [
          k,
          revision,
        ])
      } catch {
        await this.pool.query(
          `UPDATE session_file_deletions SET attempts=attempts+1,
          next_at=now()+(interval '10 seconds'*power(2,least(attempts,9))) WHERE object_key=$1 AND revision=$2`,
          [k, revision],
        )
      }
    }
  }
}
