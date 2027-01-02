import {pilotPoolTrace} from './pilot/pool-trace.js'
import pg from 'pg'
import { createPool, type DBConfig } from './db.js'

export interface RelayPools {
  control: pg.Pool;
  ingest: pg.Pool;
  query: pg.Pool;
  worker: pg.Pool;
}

type PoolEnvironment = Record<string, string | undefined>;

function bounded(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function strictBudget(raw: string | undefined, fallback: number, variable: string): number {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${variable} must be a positive decimal integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${variable} must be a positive decimal integer`);
  return value;
}

function workloadPool(
  config: DBConfig,
  name: keyof RelayPools,
  max: number,
  connectionTimeoutMillis: number,
  statementTimeoutMillis: number,
  reserve: number,
  trace: boolean,
): pg.Pool {
  const pool = createPool(config, {
    name, max, min: Math.min(max, reserve), connectionTimeoutMillis, statementTimeoutMillis,
  });
  return pilotPoolTrace(pool, name, trace);
}

export function createRelayPools(config: DBConfig, env: PoolEnvironment = process.env): RelayPools {
  const singleMax = strictBudget(env.DB_POOL_SINGLE_MAX, 16, 'DB_POOL_SINGLE_MAX');
  const totalMax = strictBudget(env.DB_POOL_TOTAL_MAX, 28, 'DB_POOL_TOTAL_MAX');
  const budgets = {
    control: bounded(env.DB_CONTROL_POOL_MAX, 4),
    ingest: bounded(env.DB_INGEST_POOL_MAX, 8),
    query: bounded(env.DB_QUERY_POOL_MAX, 8),
    worker: bounded(env.DB_WORKER_POOL_MAX, 8),
  };
  for (const [name, max] of Object.entries(budgets)) {
    if (max > singleMax) throw new Error(`DB_${name.toUpperCase()}_POOL_MAX exceeds DB_POOL_SINGLE_MAX`);
  }
  const total = Object.values(budgets).reduce((sum, max) => sum + max, 0);
  if (total > totalMax) throw new Error(`pool total ${total} exceeds DB_POOL_TOTAL_MAX ${totalMax}`);
  // Local pilots poll in pairs after the default idle retirement interval.
  // Keep a small subset of the existing budget, never raise its ceiling.
  // Remote read trials cannot enable local dispatch. This switch affects
  // database retention only, never the pilot authorization policy.
  const paired = env.POCKETCTL_PILOT_POOL_RESERVE === '1';
  const pilot = env.POCKETCTL_PILOT_LOCAL === '1' || paired;
  const trace = pilot && env.POCKETCTL_PILOT_TRACE === '1';
  // Paired trial: two heartbeat checks can overlap a queue poll.
  // LISTEN pins one query slot alongside five reads and a quota refresh.
  // Leave the fourth control and eighth query connections on demand.
  const reserve = paired ? 3 : pilot ? 2 : 0;
  const queryReserve = paired ? 7 : pilot ? 5 : 0;
  const pools = {
    // Admission must remain fast under saturation, while an admitted query
    // gets a workload-appropriate execution budget.
    control: workloadPool(config, 'control', budgets.control, 200, 1_000, reserve, trace),
    ingest: workloadPool(config, 'ingest', budgets.ingest, 500, 5_000, pilot ? 1 : 0, trace),
    query: workloadPool(config, 'query', budgets.query, 1_000, 15_000, queryReserve, trace),
    worker: workloadPool(config, 'worker', budgets.worker, 1_000, 30_000, 0, trace),
  };
  if (pilot) {
    // pg-pool removes broken idle sockets before emitting 'error'. Without
    // a listener EventEmitter throws. Do not log the error's client or DSN,
    // replay work, or change how failures on borrowed clients propagate.
    for (const [name, pool] of Object.entries(pools)) {
      pool.on('error', (err) => {
        const code = (err as { code?: string }).code;
        console.error('[db] pilot idle connection lost', name,
          code && /^[A-Z0-9]{5}$/.test(code) ? code : 'unknown');
      });
    }
  }
  console.log(`[db] pools control=${pools.control.options.max} ingest=${pools.ingest.options.max} query=${pools.query.options.max} worker=${pools.worker.options.max} total=${total}/${totalMax} single_max=${singleMax} (verify against PostgreSQL max_connections)`);
  return pools;
}

// One bounded attempt before workers start. Do not hold a transaction
// or count on min creating sockets (pg-pool only limits retirement).
export async function warmPilotPools(pools: RelayPools): Promise<void> {
  for (const pool of [pools.control, pools.ingest, pools.query]) {
    const count = pool.options.min ?? 0;
    if (!count) continue;
    const results = await Promise.allSettled(Array.from({length: count}, () => pool.connect()));
    for (const result of results) {
      if (result.status === 'fulfilled') result.value.release();
      else console.warn('[db] pilot warm connection unavailable');
    }
  }
}

export async function closeRelayPools(pools: RelayPools): Promise<void> {
  await Promise.all([...new Set(Object.values(pools))].map((pool) => pool.end()));
}
