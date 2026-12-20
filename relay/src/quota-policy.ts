import type pg from 'pg'
import { quotaEnforcementMode, resolveEntitlements, type Entitlements } from './entitlements.js'

type Query = Pick<pg.Pool, 'query'>
export type PlanLimits = Entitlements & {
  maxConcurrentTeamSessions: number | null
  maxAgentsPerTeam: number | null
  maxParallelAgentsPerTeamSession: number | null
}
export interface QuotaPolicy {
  plans: Record<'free' | 'pro', PlanLimits>
  teamIdleReleaseSeconds: number
}
type Published = { version: number; policy: QuotaPolicy }

export function initialPolicy(): QuotaPolicy {
  return {
    plans: {
      free: {
        ...resolveEntitlements('free', false, 'saas'),
        maxConcurrentTeamSessions: 1,
        maxAgentsPerTeam: 2,
        maxParallelAgentsPerTeamSession: 2,
      },
      pro: {
        ...resolveEntitlements('pro', false, 'saas'),
        maxConcurrentTeamSessions: 3,
        maxAgentsPerTeam: 6,
        maxParallelAgentsPerTeamSession: 3,
      },
    },
    teamIdleReleaseSeconds: 60,
  }
}
const unlimited: PlanLimits = {
  maxBoundDaemons: null,
  maxConcurrentSessions: null,
  maxConcurrentTeamSessions: null,
  maxAgentsPerTeam: null,
  maxParallelAgentsPerTeamSession: null,
}
export function validatePolicy(input: unknown): QuotaPolicy {
  function object(value: unknown, keys: string[], name: string): Record<string, unknown> {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      keys.some((k) => !Object.hasOwn(value, k))
    )
      throw Error('Invalid keys for ' + name)
    return value as Record<string, unknown>
  }
  const valid = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 2147483647
  const root = object(input, ['plans', 'teamIdleReleaseSeconds'], 'policy')
  if (!valid(root.teamIdleReleaseSeconds)) throw Error('Invalid teamIdleReleaseSeconds')
  const plans = object(root.plans, ['free', 'pro'], 'plans')
  for (const name of ['free', 'pro']) {
    const plan = object(plans[name], Object.keys(unlimited), name)
    for (const [k, v] of Object.entries(plan))
      if (v !== null && !valid(v)) throw Error('Invalid ' + name + '.' + k)
  }
  return input as QuotaPolicy
}

export async function initQuotaPolicy(db: Query) {
  await db.query(`CREATE TABLE IF NOT EXISTS quota_policy_versions (
    version INTEGER PRIMARY KEY, policy JSONB NOT NULL, operator TEXT NOT NULL, reason TEXT NOT NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS quota_policy_current (
      singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
      version INTEGER NOT NULL REFERENCES quota_policy_versions(version),
      revision BIGINT NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS quota_whitelist_changes (
      revision BIGINT PRIMARY KEY, user_id INTEGER NOT NULL, enabled BOOLEAN NOT NULL,
      operator TEXT NOT NULL, reason TEXT NOT NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT now());`)
  await db.query(
    `INSERT INTO quota_policy_versions (version,policy,operator,reason)
    VALUES (1,$1,'migration','initial policy') ON CONFLICT DO NOTHING`,
    [initialPolicy()],
  )
  await db.query('INSERT INTO quota_policy_current(version) VALUES(1) ON CONFLICT DO NOTHING')
}

export async function currentPolicy(db: Query, lock = false): Promise<Published> {
  const row = (
    await db.query(`SELECT v.version,v.policy FROM quota_policy_current h JOIN quota_policy_versions v USING(version)
    WHERE singleton ${lock ? 'FOR UPDATE OF h' : ''}`)
  ).rows[0]
  if (!row) throw Error('Missing quota policy')
  return { version: row.version, policy: validatePolicy(row.policy) }
}

export function effectiveLimits(policy: QuotaPolicy, plan: string, whitelist: boolean) {
  return whitelist || process.env.POCKETCTL_MODE === 'self-hosted'
    ? unlimited
    : policy.plans[plan === 'pro' ? 'pro' : 'free']
}

// Fetch the actor and published policy in one statement. A broken or absent
// configuration must fail the request rather than silently remove the cap.
export async function accountQuota(db: Query, userId: number, published?: Published) {
  const row = (
    await db.query(
      published
        ? 'SELECT plan, whitelist FROM users WHERE id = $1'
        : `SELECT plan, whitelist, v.version, v.policy, h.revision FROM users CROSS JOIN quota_policy_current h
       JOIN quota_policy_versions v ON v.version=h.version WHERE users.id = $1 AND h.singleton`,
      [userId],
    )
  ).rows[0]
  if (!row) throw Error('Quota account not found')
  const { plan, whitelist } = row
  const policy = published?.policy ?? validatePolicy(row.policy)
  const limits = effectiveLimits(policy, plan, whitelist)
  return {
    plan,
    version: published?.version ?? row.version,
    revision: row.revision,
    limits,
    enforced: quotaEnforcementMode() === 'enforce' ? limits : unlimited,
    idleSeconds: policy.teamIdleReleaseSeconds,
  }
}

type Audit = { operator: string; reason: string }
export function validateQuotaAudit(input: Audit) {
  if (
    !input.operator?.trim() ||
    input.operator.length > 100 ||
    !input.reason?.trim() ||
    input.reason.length > 1000
  )
    throw Error('An operator and a reason are required')
}
export async function quotaTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>) {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const result = await fn(c)
    await c.query('COMMIT')
    return result
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally {
    c.release()
  }
}
async function notify(client: Query, version: number) {
  const row = (
    await client.query(
      `UPDATE quota_policy_current SET version=$1, revision=revision+1 WHERE singleton RETURNING revision`,
      [version],
    )
  ).rows[0]
  await client.query("SELECT pg_notify('quota_policy_changed',$1)", [String(row.revision)])
  return row.revision
}
export async function publishPolicy(
  pool: pg.Pool,
  input: Audit & { expectedVersion: number; policy: QuotaPolicy },
) {
  validateQuotaAudit(input)
  const next = validatePolicy(input.policy)
  return quotaTransaction(pool, async (client) => {
    const old = await currentPolicy(client, true)
    if (old.version !== input.expectedVersion) throw Error('Quota policy version conflict')
    const version = old.version + 1
    await client.query('INSERT INTO quota_policy_versions(version,policy,operator,reason) VALUES($1,$2,$3,$4)', [
      version,
      next,
      input.operator,
      input.reason,
    ])
    await notify(client, version)
    return { version, previous_version: old.version, policy: next }
  })
}
export async function setWhitelist(pool: pg.Pool, input: Audit & { userId: number; enabled: boolean }) {
  validateQuotaAudit(input)
  return quotaTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [input.userId])
    const user = (await client.query('SELECT whitelist FROM users WHERE id=$1 FOR UPDATE', [input.userId])).rows[0]
    if (!user) throw Error('Account not found')
    if (Boolean(user.whitelist) === input.enabled) return { changed: false }
    const policy = await currentPolicy(client, true)
    await client.query('UPDATE users SET whitelist=$2 WHERE id=$1', [input.userId, input.enabled])
    const revision = await notify(client, policy.version)
    await client.query(
      `INSERT INTO quota_whitelist_changes(revision,user_id,enabled,operator,reason)
      VALUES($1,$2,$3,$4,$5)`,
      [revision, input.userId, input.enabled, input.operator, input.reason],
    )
    return { changed: true, revision }
  })
}
