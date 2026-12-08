import type pg from 'pg'

const indexes = [
  {
    name: 'events_dialogue_control',
    keys: "session_id,(body_header->>'turn_id')",
    keyCount: 2,
    predicate: `source_classification ? 'memory_source' AND (source_classification#>>'{memory_source,skill_state}' IS DISTINCT FROM 'non_skill'
      OR source_classification#>>'{memory_source,lineage_complete}' IS DISTINCT FROM 'true' OR source_classification#>>'{memory_source,skill_invocation_id}' IS NOT NULL)`,
  },
  {
    name: 'events_dialogue_stream',
    keys: "session_id,(body_header->>'turn_id'),(body_header->>'stream_id')",
    keyCount: 3,
    predicate: "event_type='agent_text' AND body_header->>'actor_scope'='root'",
  },
] as const

interface IndexState {
  keys: string[]
  predicate: string | null
  last_key: string
  usable: boolean
  ordinary: boolean
}

async function state(client: pg.PoolClient, name: string): Promise<IndexState | undefined> {
  const {rows} = await client.query<IndexState>(`
    SELECT ARRAY(SELECT json_build_array(pg_get_indexdef(i.indexrelid, pos, false),
                      i.indclass[pos-1], i.indcollation[pos-1], i.indoption[pos-1])::text
                  FROM generate_series(1, i.indnkeyatts) pos ORDER BY pos) AS keys,
           pg_get_expr(i.indpred, i.indrelid) AS predicate,
           pg_get_indexdef(i.indexrelid, i.indnkeyatts, false) AS last_key,
           i.indisvalid AND i.indisready AND i.indislive AS usable,
           i.indrelid='public.events'::regclass AND am.amname='btree'
             AND NOT (i.indisunique OR i.indisclustered OR i.indisreplident OR i.indisexclusion)
             AND i.indnatts=i.indnkeyatts AS ordinary
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
    WHERE i.indexrelid=to_regclass($1)`, ['public.'+name])
  return rows[0]
}

// Both generations have the same key prefix and partial predicate. The older
// generation adds the unique event ID, preventing B-tree posting-list deduplication.
function matchesLegacy(legacy: IndexState, compact: IndexState): boolean {
  return legacy.ordinary && compact.ordinary && legacy.last_key === 'id'
    && legacy.predicate === compact.predicate && legacy.keys.length === compact.keys.length + 1
    && compact.keys.every((key, index) => key === legacy.keys[index])
}

async function installIndex(client: pg.PoolClient, index: typeof indexes[number]) {
  const name = index.name
  const build = name+'_compact_build'
  const retired = name+'_with_id_old'
  const create = (target: string) => client.query(`CREATE INDEX CONCURRENTLY ${target}
    ON public.events (${index.keys}) WHERE ${index.predicate}`)

  let active = await state(client, name)
  if (!active) {
    await create(name)
    return
  }
  if (!active.ordinary) throw new Error('unexpected dialogue index: '+name)
  if (active.keys.length !== index.keyCount) {
    if (active.keys.length !== index.keyCount + 1 || active.last_key !== 'id' || await state(client, retired))
      throw new Error('unexpected legacy dialogue index: '+name)
    let candidate = await state(client, build)
    if (candidate && !candidate.usable) {
      if (!matchesLegacy(active, candidate)) throw new Error('unexpected dialogue index candidate: '+build)
      await client.query('DROP INDEX CONCURRENTLY public.'+build)
      candidate = undefined
    }
    if (!candidate) {
      await create(build)
      candidate = await state(client, build)
    }
    if (!candidate?.usable || !matchesLegacy(active, candidate)) throw new Error('incompatible dialogue index candidate: '+build)
    // Keep the public names visible to both old and new Memory readers. If a
    // lock times out, the valid candidate can be reused on the next invocation.
    await client.query('BEGIN')
    try {
      await client.query("SET LOCAL lock_timeout='1s'")
      await client.query(`ALTER INDEX public.${name} RENAME TO ${retired}`)
      await client.query(`ALTER INDEX public.${build} RENAME TO ${name}`)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
    active = candidate
  }

  if (!active.usable) await client.query('REINDEX INDEX CONCURRENTLY public.'+name)
  const old = await state(client, retired)
  if (old) {
    if (!matchesLegacy(old, active)) throw new Error('unexpected retired dialogue index: '+retired)
    await client.query('DROP INDEX CONCURRENTLY public.'+retired)
  }
}

export async function installCompactDialogueIndexes(client: pg.PoolClient) {
  // Concurrent builds and drops span transactions. Serialize explicit migrators
  // on their dedicated connection, including recovery after a partial upgrade.
  const lock = "hashtextextended('pocketctl:compact-dialogue-indexes',0)"
  await client.query(`SELECT pg_advisory_lock(${lock})`)
  try {
    for (const index of indexes) await installIndex(client, index)
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${lock})`)
  }
}
