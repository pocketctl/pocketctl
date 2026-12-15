import type pg from 'pg'

type DB = Pick<pg.Pool,'query'>
export interface RetirementPage {
  scanned: number
  eligible: number
  invalid: number
  removed: number
  done: boolean
  phase: 'dual_read' | 'enabled' | 'paused'
}
async function page(db: DB, batch: number, write: boolean): Promise<RetirementPage> {
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 128) throw Error('native_retirement_invalid_batch')
  const result = await db.query<{page: RetirementPage}>(
    'SELECT public.native_retirement_batch($1::integer,$2::boolean) AS page',[batch,write])
  return result.rows[0].page
}
/** Caller owns the READ ONLY transaction and verifies database identity. */
export const inspectRetiredPublications = (db: DB, batch: number) => page(db,batch,false)
/** Caller owns the scheduler transaction, including timeout, lease and checkpoint. */
export const compactRetiredPublications = (db: DB, batch: number) => page(db,batch,true)
