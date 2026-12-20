import pg from 'pg'
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { parseTeamAccessArgs } from './team-access-main.js'
import {
  accountQuota,
  currentPolicy,
  publishPolicy,
  setWhitelist,
  validatePolicy,
  type QuotaPolicy,
} from './quota-policy.js'
import { UNSETTLED_RESERVATION_COUNT_SQL } from './quota.js'
import { reconcileLegacyQuota } from './quota-reconciliation.js'

async function preview(pool: pg.Pool, policy: QuotaPolicy) {
  // Use the admission query itself, including de-duplication of pending resumes.
  const usage = UNSETTLED_RESERVATION_COUNT_SQL.replaceAll('$1', 'u.id')
  const { rows } = await pool.query(
    `WITH limits AS (
    SELECT u.id, $1::jsonb->'plans'->(CASE WHEN u.plan='pro' THEN 'pro' ELSE 'free' END) AS p
    FROM users u WHERE NOT COALESCE(u.whitelist,false)
  ) SELECT
    (SELECT count(*)::int FROM limits u CROSS JOIN LATERAL (${usage}) q
      WHERE q.active_count+q.reservation_count>(p->>'maxConcurrentSessions')::int) AS over_sync,
    (SELECT count(*)::int FROM limits u WHERE (SELECT count(*) FROM daemons WHERE user_id=u.id)>(p->>'maxBoundDaemons')::int) AS over_hosts,
    (SELECT count(*)::int FROM collaboration_teams t JOIN limits u ON u.id=t.creator_user_id
      WHERE (SELECT count(*) FROM team_agent_offers o WHERE o.team_id=t.team_id AND o.state='active')>(p->>'maxAgentsPerTeam')::int) AS over_teams,
    (SELECT count(*)::int FROM limits u WHERE (SELECT count(distinct c.team_session_id) FROM collaboration_calls c
      JOIN collaboration_sessions s USING(team_session_id) WHERE s.creator_user_id=u.id AND c.state IN ('accepted','dispatched','uncertain'))
      >(p->>'maxConcurrentTeamSessions')::int) AS over_chat_owners,
    (SELECT count(*)::int FROM collaboration_sessions s JOIN limits u ON u.id=s.creator_user_id
      WHERE (SELECT count(*) FROM collaboration_calls c WHERE c.team_session_id=s.team_session_id
        AND c.state IN ('accepted','dispatched','uncertain'))>(p->>'maxParallelAgentsPerTeamSession')::int) AS over_parallel,
    (SELECT count(*)::int FROM daemons d JOIN limits u ON u.id=d.user_id
      WHERE p->>'maxConcurrentSessions' IS NOT NULL AND d.status='online' AND NOT (d.collaboration_capabilities ? 'session_sync_v1')) AS legacy_online`,
    [policy],
  )
  return rows[0]
}

async function run(pool: pg.Pool, [kind, action, ...args]: string[]) {
  if (kind === 'reconcile') {
    if (action !== 'preview' && action !== 'apply') throw Error('Usage: reconcile preview | apply --expected DIGEST --operator NAME --reason TEXT')
    const { values } = parseArgs({ args, options: {
      'reviewed-create': { type: 'string' }, expected: { type: 'string' },
      operator: { type: 'string' }, reason: { type: 'string' },
    } })
    return reconcileLegacyQuota(pool, {
      action, reviewedCreate: values['reviewed-create'],
      expected: values.expected, operator: values.operator, reason: values.reason,
    })
  }
  if (kind === 'whitelist') {
    const input = parseTeamAccessArgs([action, ...args])
    const changed =
      input.action === 'status' ? {} : await setWhitelist(pool, { ...input, enabled: input.action === 'enable' })
    const account = await accountQuota(pool, input.userId)
    const user = (await pool.query('SELECT whitelist FROM users WHERE id=$1', [input.userId])).rows[0]
    return {
      ...changed,
      user_id: input.userId,
      whitelist: user.whitelist,
      plan: account.plan,
      limits: account.limits,
      policy_version: account.version,
      note: 'Whitelist also affects Pro push eligibility. Team access remains separate.',
    }
  }
  const { values: v } = parseArgs({
    args,
    options: {
      file: { type: 'string' },
      out: { type: 'string' },
      'expected-version': { type: 'string' },
      operator: { type: 'string' },
      reason: { type: 'string' },
      version: { type: 'string' },
    },
  })
  const current = await currentPolicy(pool)
  if (action === 'status') return current
  if (action === 'export' && v.out) {
    await writeFile(v.out, JSON.stringify(current.policy, null, 2) + '\n', { flag: 'wx' })
    return { version: current.version, out: v.out }
  }
  if (!['check', 'apply', 'rollback'].includes(action))
    throw Error('Usage: status | export --out PATH | check/apply --file PATH | rollback --version N')
  if (String(current.version) !== v['expected-version'])
    throw Error('Missing --expected-version or version conflict')
  const policy = validatePolicy(
    action === 'rollback'
      ? (await pool.query('SELECT policy FROM quota_policy_versions WHERE version=$1', [v.version])).rows[0]
          ?.policy
      : JSON.parse(await readFile(v.file!, 'utf8')),
  )
  if (action === 'check')
    return {
      previous: current,
      next: policy,
      affected: await preview(pool, policy),
      unlimited: Object.entries(policy.plans).flatMap(([name, p]) =>
        Object.entries(p)
          .filter(([, n]) => n === null)
          .map(([k]) => name + '.' + k),
      ),
    }
  return publishPolicy(pool, {
    expectedVersion: current.version,
    policy,
    operator: v.operator!,
    reason: v.reason!,
  })
}
async function main() {
  if (!process.env.DATABASE_URL) throw Error('DATABASE_URL is required')
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, statement_timeout: 60000 })
  try {
    console.log(JSON.stringify(await run(pool, process.argv.slice(2)), null, 2))
  } finally {
    await pool.end()
  }
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
