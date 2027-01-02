// Synthetic loopback fixture. Only used by browser-tests/board.html?round4.
import { boardSource } from '../src/board/source'
import { workspaceReader } from '../src/board/workspace'
const at = (sec: number) => new Date(Date.UTC(2026, 11, 30, 8, 0, sec)).toISOString()
const sessions = ['sample-main', 'handoff', 'review'].map((session_id, i) => ({
  user_id: 1,
  id: 4 + i,
  board_row: String(4 + i),
  session_id,
  daemon_id: i === 1 ? 'r4-b2' : 'r4-b',
  title: ['R4-local · 双仓开发', '独立执行', '只读复核'][i],
  agent_type: 'codex',
  status: i ? 'idle' : 'running',
  last_activity_at: at(60 - i),
}))
const snapshot = {
  workspace_id: 'two-repos',
  requirement_ref: 'R4-local',
  revision: 'r4-g1',
  row: '4',
  session_id: 'sample-main',
  daemon_id: 'r4-b',
  environment: 'local',
  snapshot_id: '4'.repeat(64),
  checked_at: at(30),
  versions: ['api', 'web'].map((repository_id, i) => ({
    repository_id,
    source: 'host_git',
    expected_branch: 'main',
    branch: 'main',
    commit_sha: (i ? 'b' : 'a').repeat(40),
    worktree: i ? 'dirty' : 'clean',
    state: 'ready',
  })),
}
const report = {
  repository_id: 'api',
  commit_sha: 'a'.repeat(40),
  source: 'host',
  request_id: 'query-1',
  status: 'failed',
  tool_result: 'passed',
  pipeline_id: 'run-1',
  report_id: 'report-1',
  checked_at: at(30),
  check_id: 'git',
}
export function roundFour(mode: () => string) {
  let reads = 0
  function read() {
    document.documentElement.dataset.reads = String(++reads)
  }
  window.fetch = async (url, init) => {
    if (init?.method && init.method !== 'GET') throw Error('read only')
    read()
    const path = new URL(String(url), location.href).pathname
    if (path.endsWith('session-projects')) return Response.json({ projects: [] })
    if (path.endsWith('organized-sessions')) return Response.json({ sessions })
    if (path.endsWith('/summary'))
      return Response.json(sessions.find((s) => path.includes('/' + s.session_id + '/')))
    if (path.includes('/evidence/')) return Response.json({ userId: 1, snapshot, report })
    if (path.endsWith('/items'))
      return Response.json({
        capabilities: { enabled: true, mode: 'on', providers: { codex: { projection: true } } },
        items: [
          {
            item_id: 'decision-1',
            revision: 1,
            kind: 'approval',
            state: 'open',
            request_id: 'approval-1',
            provider: 'codex',
            session: { id: 'sample-main' },
            daemon: { id: 'r4-b' },
          },
        ],
      })
    throw Error('unexpected read')
  }
  return boardSource(
    async () => {
      read()
      return mode() === 'revoked'
        ? null
        : {
            userId: 1,
            hosts: ['r4-b', 'r4-b2'],
            personal: true,
            teams: [],
            allow: ['board.read', 'workspace.read', 'verify.read'],
            revision: 'r4-g1',
          }
    },
    () => 1,
    {
      workspace: () =>
        workspaceReader({
          list: async () => {
            read()
            return [snapshot]
          },
          check: async () => snapshot,
        }),
      personalTiming: async (daemon_id, session_id, row) => {
        read()
        const main = row === '4'
        return {
          userId: 1,
          session_id,
          row,
          daemon_id,
          partial: true,
          truncated: false,
          samples: main ? 1 : 0,
          tokens: {
            total: main ? '100' : null,
            input: main ? '80' : null,
            output: main ? '20' : null,
            cacheRead: main ? '10' : null,
            cacheCreate: null,
          },
          tools: main ? 1 : null,
          waits: main ? [{ id: 'resolved', start: at(1), end: at(6) }] : [],
          turns: main
            ? ['a', 'b'].map((turn_id, i) => ({
                turn_id,
                event_id: String(11 + i),
                state: 'completed',
                start: at(i * 10),
                end: at(20 + 10 * i),
              }))
            : [],
        }
      },
      links: async () => {
        read()
        return sessions.slice(1).map((s, i) => ({
          userId: 1,
          revision: snapshot.revision,
          workspace_id: snapshot.workspace_id,
          requirement_ref: snapshot.requirement_ref,
          source: snapshot,
          target: { ...s, row: s.board_row },
          request_id: 'delivery-' + i,
          create_id: 'create-' + i,
          phase: 'accepted',
          mode: i ? 'review' : 'execute',
          opinion: i ? 'confirmed' : undefined,
        }))
      },
    },
  )
}
