import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const root = resolve(process.argv[2])
const mode = process.argv[3]
const pg = createRequire(root + '/package.json')('pg')
const load = (file) => import(root + '/dist/' + file + '.js')
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
async function check() {
  if (mode === 'publish') {
    const { createPostgresExtensionJournalSink } = await load('extensions/journal')
    const sink = createPostgresExtensionJournalSink({ sharedHeaders: true, consumerPolicy: true })
    const client = await pool.connect()
    try {
      await client.query('begin')
      for (const row of (
        await client.query('select id,session_id,event_type,payload from events order by id')
      ).rows)
        await sink.appendCanonicalEvent(client, {
          sourceEventId: row.id,
          ownerUserId: 1,
          sessionId: row.session_id,
          eventType: row.event_type,
          payload: row.payload,
          occurredAt: null,
        })
      await client.query('commit')
    } finally {
      client.release()
    }
    return
  }
  const { getUserProfile } = await load('db')
  const c = await pool.connect()
  try {
    await c.query('BEGIN READ ONLY')
    assert.equal((await getUserProfile(c, 1))?.email, 'fixture@example.invalid')
    assert.equal(
      (await c.query('select count(*)::int n from events where source_sequence is not null')).rows[0].n,
      2,
    )
    await c.query('COMMIT')
  } finally {
    c.release()
  }
  if (mode === 'old') return
  const { handoffJournal } = await load('session-handoff/journal')
  const { ReviewNotes } = await load('agent-integration/review-notes')
  const journal = handoffJournal(pool)
  const source = { row: '1', session_id: 'primary', daemon_id: 'a', revision: '1' }
  const target = { row: '2', session_id: 'review', daemon_id: 'b', revision: '1' }
  const key = 'fixture-request'
  const entry = {
    request_id: key,
    source,
    target,
    operation: 'deliver',
    mode: 'review',
    phase: 'waiting',
    refs: [{ origin: 'event', event_id: '1' }],
    preview_sha256: createHash('sha256').update('fixture').digest('hex'),
  }
  if (mode === 'denied') {
    await assert.rejects(journal.claim(1, entry), { code: '42501' })
    return
  }
  const row = (
    await pool.query(`select (select count(*)::int from session_watch_team_fences where session_row=3) as fences,
 (select count(*)::int from session_watch_state where session_row=1) as retained,
 (select count(*)::int from session_watch_state where session_row=3) as stale,
 (select count(*)::int from session_watch_terminals where session_row=3 and delivery_revoked and watch_id is null and device_ids is null) as removed,
 (select count(*)::int from session_watch_terminals where session_row=1 and not delivery_revoked and device_ids is not null) as kept`)
  ).rows[0]
  assert.deepEqual(row, { fences: 1, retained: 1, stale: 0, removed: 1, kept: 1 })
  if (mode === 'claim') {
    assert.equal(await journal.claim(1, entry), true)
    await journal.save(1, entry, {
      ...entry,
      phase: 'accepted',
      confirmed_at: new Date().toISOString(),
      evidence: 'native_echo',
    })
  }
  assert.equal(await journal.claim(1, entry), false)
  assert.equal((await journal.history(1, '1')).length, 1)
  // Runtime identities are synthetic. Journal, event reads and acknowledgement are real PG.
  const notes = new ReviewNotes(pool, {
    async authorize(db, user, id) {
      const r = await db.query('select record from session_handoffs where user_id=$1 and request_id=$2', [
        user,
        id,
      ])
      return r.rowCount
        ? {
            userId: user,
            record: r.rows[0].record,
            grant: 'fixture',
            version: '1',
            primary: 'a',
            reviewer: 'b',
            readOnly: true,
          }
        : null
    },
    echo: async () => ({ ...target, msg_id: key, turn_id: 'turn', identity: 'fixture', text: 'fixture' }),
    result: async (db) => ({
      target_row: '2',
      turn_id: 'turn',
      reviewer: 'b',
      highImpact: false,
      outcome: 'completed',
      event_id: '2',
      text: (
        await db.query(
          "select payload->>'text' as content from events where id=2 and user_id=1 and session_id='review'",
        )
      ).rows[0].content,
    }),
  })
  const note = await notes.lookup(1, key, '1')
  assert.equal(note.state, mode === 'claim' ? 'human_review' : 'confirmed')
  assert.equal(note.note.text, 'review')
  assert.equal((await notes.lookup(1, key, '1', '2')).state, 'confirmed')
  await assert.rejects(notes.lookup(1, key, '1', '3'), /stale/)
  assert.equal((await pool.query('select count(*)::int n from pilot_review_notes')).rows[0].n, 1)
}
try {
  await check()
  console.log('probe', mode, 'ok')
} finally {
  await pool.end()
}
