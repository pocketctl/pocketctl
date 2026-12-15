import type { PreparedShare } from './selection.js';
import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';

export interface ShareRecord {
  id: string; user_id: number; session_id: string; title: string; session_title?: string;
  access?: 'self'|'public'|null; turn_count?: number|null; redacted?: boolean|null; fingerprint?: string|null;
  created_at: Date; expires_at: Date; revoked_at: Date | null; server_time: Date;
}
export interface ShareStore {
  create(userId: number, sessionId: string, requestId: string, settings?: PreparedShare): Promise<ShareRecord>;
  lookup?(userId: number, requestId: string): Promise<ShareRecord | null>;
  list(userId: number, sessionId?: string): Promise<ShareRecord[]>;
  get(userId: number, id: string): Promise<ShareRecord | null>;
  revoke(userId: number, id: string): Promise<ShareRecord | null>;
}
export class ShareConflict extends Error {}
export class ShareLimit extends Error {}

export async function initSessionShareSchema(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_share_links (
      id UUID PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id VARCHAR(64) NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      request_id UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      UNIQUE(user_id, request_id)
    );
    ALTER TABLE session_share_links
      ADD COLUMN IF NOT EXISTS share_title text,
      ADD COLUMN IF NOT EXISTS access text,
      ADD COLUMN IF NOT EXISTS turn_count integer,
      ADD COLUMN IF NOT EXISTS redacted boolean,
      ADD COLUMN IF NOT EXISTS fingerprint text,
      DROP CONSTRAINT IF EXISTS session_share_links_check;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='session_share_links'::regclass AND conname='share_settings_valid') THEN
        ALTER TABLE session_share_links ADD CONSTRAINT share_settings_valid CHECK (
          CASE WHEN access IS NULL THEN share_title IS NULL AND turn_count IS NULL AND redacted IS NULL
            AND fingerprint IS NULL AND expires_at-created_at=interval '15 minutes'
          ELSE access IN ('self','public') AND share_title IS NOT NULL AND COALESCE(turn_count,0)>0
            AND redacted IS NOT NULL AND fingerprint IS NOT NULL
            AND expires_at-created_at IN(interval '15 minutes',interval '24 hours',interval '168 hours') END);
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS session_share_turns (
      share_id uuid REFERENCES session_share_links(id) ON DELETE CASCADE,
      ordinal integer NOT NULL, ids bigint[] NOT NULL, version text NOT NULL,
      PRIMARY KEY(share_id,ordinal)
    );
    ALTER TABLE session_share_turns ADD COLUMN IF NOT EXISTS pages jsonb;
    CREATE INDEX IF NOT EXISTS session_share_active ON session_share_links(user_id, expires_at DESC);
  `);
}
const projection = `l.*, COALESCE(l.share_title,s.title) AS title, s.title AS session_title, clock_timestamp() AS server_time`;
const owned = `JOIN sessions s ON s.session_id=l.session_id AND s.user_id=l.user_id AND s.content_state NOT IN ('deleting','deleted')`;
export function postgresShareStore(pool: Pool): ShareStore {
  const get = async (userId: number, id: string) => {
    const result = await pool.query<ShareRecord>(`SELECT ${projection} FROM session_share_links l ${owned} WHERE l.user_id=$1 AND l.id=$2`, [userId, id]);
    return result.rows[0] ?? null;
  };
  return {
    get,
    async lookup(userId, requestId) {
      const result = await pool.query<ShareRecord>(`SELECT ${projection} FROM session_share_links l ${owned}
        WHERE l.user_id=$1 AND l.request_id=$2`,[userId,requestId]);
      return result.rows[0] ?? null;
    },
    async list(userId, sessionId) {
      const result = await pool.query<ShareRecord>(`SELECT ${projection} FROM session_share_links l ${owned}
        WHERE l.user_id=$1 AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp()
        AND ($2::text IS NULL OR l.session_id=$2) ORDER BY l.created_at DESC,l.id DESC`, [userId, sessionId ?? null]);
      return result.rows;
    },
    async create(userId, sessionId, requestId, settings) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Serialize per owner: concurrent retries and the active-link quota are atomic.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('session-share'),$1)`, [userId]);
        const previous = await client.query<ShareRecord>(`SELECT ${projection} FROM session_share_links l ${owned} WHERE l.user_id=$1 AND l.request_id=$2`, [userId, requestId]);
        if (previous.rows[0]) {
          if (previous.rows[0].session_id !== sessionId || (previous.rows[0].fingerprint ?? null) !== (settings?.fingerprint ?? null)) throw new ShareConflict();
          await client.query('COMMIT');
          return previous.rows[0];
        }
        const count = await client.query(`SELECT count(*)::int AS n FROM session_share_links WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [userId]);
        if (count.rows[0].n >= 100) throw new ShareLimit();
        const id = randomUUID();
        const result = await client.query<ShareRecord>(`WITH inserted AS (
          INSERT INTO session_share_links(id,user_id,session_id,request_id,created_at,expires_at,share_title,access,turn_count,redacted,fingerprint)
          SELECT $1::uuid,$2::int,$3::varchar(64),$4::uuid,date_trunc('second',statement_timestamp()),date_trunc('second',statement_timestamp())+$5::int*interval '1 second',
                 $6,$7,$8,$9,$10
          FROM sessions WHERE session_id=$3::varchar(64) AND user_id=$2::int AND content_state NOT IN ('deleting','deleted') AND session_id NOT LIKE 'pending-%'
          RETURNING *)
          SELECT ${projection} FROM inserted l ${owned}`,
          [id,userId,sessionId,requestId,settings?.ttl_seconds ?? 900,settings?.title,settings?.access,
            settings?.entries.length,settings?.redact,settings?.fingerprint]);
        if (!result.rows[0]) throw new ShareConflict();
        if (settings) {
          await client.query(`INSERT INTO session_share_turns(share_id,ordinal,ids,version,pages)
            SELECT $1,n,ARRAY(SELECT jsonb_array_elements_text(entry->'ids')::bigint),entry->>'version',entry->'pages'
            FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(entry,n)`,[id,JSON.stringify(settings.entries)]);
        }
        await client.query('COMMIT');
        return result.rows[0];
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
    async revoke(userId, id) {
      await pool.query(`UPDATE session_share_links l SET revoked_at=COALESCE(l.revoked_at,clock_timestamp())
        FROM sessions s WHERE l.id=$2 AND l.user_id=$1 AND s.session_id=l.session_id AND s.user_id=l.user_id AND s.content_state NOT IN ('deleting','deleted')`, [userId,id]);
      return get(userId,id);
    },
  };
}
