import { withSessionHistoryScope } from '../session-history/postgres-reader.js'
import type { Pool } from 'pg'
import { describe, expect, test, vi } from 'vitest'
import { PAGE_BYTES, PAGE_ROWS, readSharePage } from '../session-share/page.js'
import { shareFragment } from '../session-share/render.js'

// Use the actual hydration and both authority checks. Keep ids larger than
// Number.MAX_SAFE_INTEGER to expose any accidental cursor conversion.
const key = (n: number) => String(9007199254740992n + BigInt(n))
function database(sizes: number[]) {
  const rows = sizes.map((bytes, i) => ({
    key: key(i), id: key(i), event_type: 'agent_text', user_id: 7, bytes,
    payload: {text: 'a'.repeat(bytes - 11)},
  }))
  const query = vi.fn(async (sql: string, args: any[]) => {
    if (sql.includes('AS last')) return {rows: [{last:rows.at(-1)?.key}]}
    if (sql.includes('AS key')) {
      expect(sql).toContain('id>$2::bigint AND id<=$3::bigint')
      expect(sql).toContain('ORDER BY id ASC LIMIT $4')
      expect(args[3]).toBe(PAGE_ROWS+1)
      return {rows:rows.filter(r=>BigInt(r.key)>BigInt(args[1]) && BigInt(r.key)<=BigInt(args[2])).slice(0,args[3])}
    }
    if (sql.includes('SELECT 1 AS history_access FROM sessions')) return {rows:[{history_access:1}]}
    if (sql.includes('WITH selected_events')) return {rows:args[0].map((id:string)=>({id}))}
    expect(sql).toContain('id=ANY($2::bigint[])')
    expect(sql).toContain('LIMIT $3')
    expect(args[1].length).toBeLessThanOrEqual(PAGE_ROWS)
    return {rows:rows.filter(r=>args[1].includes(r.key))}
  })
  return {pool:{query} as unknown as Pool, rows}
}

describe('public share pagination', () => {
  test('caps rows, stays below the opening ceiling and prefers a turn boundary', async () => {
    const {pool, rows} = database(Array(81).fill(20))
    rows[51].event_type = 'user_text'
    const first = await withSessionHistoryScope({ userId: 7 }, () => readSharePage(pool, 'session'))
    expect(first.events).toHaveLength(51)
    expect(first.next).toEqual({after:key(50),through:key(80)})
    rows.push({...rows[80],key:key(81),id:key(81)})
    const second = await withSessionHistoryScope({ userId: 7 }, () => readSharePage(pool, 'session', first.next))
    expect(second.next).toBeUndefined()
    expect([...first.events,...second.events].map(r=>r.id)).toEqual(rows.slice(0,81).map(r=>r.id))
  })
  test('limits payload bytes and advances past a single oversize event', async () => {
    const {pool} = database([PAGE_BYTES/2,PAGE_BYTES/2,PAGE_BYTES+1,100])
    const first = await withSessionHistoryScope({ userId: 7 }, () => readSharePage(pool,'session'))
    expect(first.events).toHaveLength(2)
    const second = await withSessionHistoryScope({ userId: 7 }, () => readSharePage(pool,'session',first.next))
    expect(second.events.map(r=>r.id)).toEqual([key(2)])
    expect((await withSessionHistoryScope({ userId: 7 }, () => readSharePage(pool,'session',second.next))).events.map(r=>r.id)).toEqual([key(3)])
  })
  test('keeps a UTF-8 stream suffix visible across a hard page split', () => {
    const html = shareFragment([{id:key(12),event_type:'agent_text',payload:{
      stream_id:'s',chunk_seq:1,byte_offset:3,total_bytes:6,text:'好',final:true,
    }}],{cursor:'page',continuation:true})
    expect(html).toContain('接上段')
    expect(html).toContain('<p>好</p>')
    expect(html).not.toContain('回复尚不完整')
  })
})
