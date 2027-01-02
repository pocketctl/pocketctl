// Supply E's sanitized board-v1.json and a static Board build. No account or external traffic.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const [packetPath, site] = process.argv.slice(2)
const packet = JSON.parse(readFileSync(packetPath, 'utf8'))
const { snapshot: s, userId } = packet
const at = (sec) => new Date(Date.UTC(2026, 11, 30, 8, 0, sec)).toISOString()
const sessions = [s.session_id, 'b41-target', 'b41-review'].map((id, i) => ({
  id: String(Number(s.row) + i),
  board_row: String(Number(s.row) + i),
  user_id: userId,
  daemon_id: s.daemon_id,
  session_id: id,
  title: ['R4-local', 'Execution', 'Review'][i],
  status: i ? 'idle' : 'running',
  agent_type: 'codex',
  last_activity_at: at(40 - i),
}))
const point = (x) => ({ session_id: x.session_id, row: x.board_row, daemon_id: x.daemon_id })
function evidence(mode) {
  const v = structuredClone(packet)
  const [a, b] = v.reports
  if (mode === 'reverse') {
    v.reports.reverse()
    v.snapshot.versions.reverse()
  }
  if (mode === 'missing') {
    v.reports = [b]
    v.partial = true
  }
  if (mode === 'conflict') v.reports.push(a)
  if (mode === 'truncated') v.truncated = true
  if (mode === 'unknown') a.status = 'result_unknown'
  if (mode === 'failed')
    Object.assign(a, {
      status: 'failed',
      platform_result: 'failed',
      pipeline_id: 'run',
      report_id: 'report',
      check_id: 'test',
      checked_at: at(30),
    })
  if (mode === 'stale') {
    v.snapshot.snapshot_id = 'f'.repeat(64)
    v.snapshot.versions[0].commit_sha = 'e'.repeat(40)
  }
  return v
}
function fixture(mode, path) {
  if (path === '/grant')
    return mode === 'revoked'
      ? null
      : {
          userId,
          personal: true,
          teams: [],
          revision: s.revision,
          allow: ['board.read', 'workspace.read', 'verify.read'],
          hosts: [s.daemon_id],
        }
  if (path.endsWith('session-projects')) return { projects: [] }
  if (path.endsWith('organized-sessions')) return { sessions }
  if (path.endsWith('/summary')) return sessions.find((x) => path.includes('/' + x.session_id + '/'))
  if (path.endsWith('/items')) return { items: [], capabilities: { enabled: true, mode: 'on' } }
  if (path === '/bindings') return [s]
  if (path.includes('/evidence/')) return evidence(mode)
  if (path === '/links')
    return sessions
      .slice(1)
      .map((x, i) => ({
        userId,
        workspace_id: s.workspace_id,
        requirement_ref: s.requirement_ref,
        revision: s.revision,
        snapshot_id: s.snapshot_id,
        versions: s.versions,
        source: point(sessions[0]),
        target: point(x),
        request_id: 'send-' + i,
        create_id: 'create-' + i,
        native_received: i === 1 ? true : undefined,
        mode: i ? 'review' : 'execute',
        phase: 'accepted',
        opinion: i ? 'confirmed' : undefined,
      }))
  if (path.startsWith('/timing/')) {
    const x = sessions.find((x) => path.endsWith('/' + x.session_id))
    const main = x === sessions[0]
    return {
      ...point(x),
      userId,
      tools: null,
      samples: main ? 1 : 0,
      partial: true,
      truncated: false,
      turns: main
        ? ['first', 'second'].map((turn_id, i) => ({
            turn_id,
            event_id: String(51 + i),
            state: 'completed',
            start: at(i * 10),
            end: at(20 + i * 10),
          }))
        : [],
      waits: main ? [{ id: 'resolved', start: at(1), end: at(6) }] : [],
      tokens: {
        total: main ? '100' : null,
        input: main ? '80' : null,
        output: main ? '20' : null,
        cacheRead: main ? '10' : null,
        cacheCreate: null,
      },
    }
  }
}
createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') return res.writeHead(405).end()
  if (/^\/(browser-tests\/board\.html|assets\/[a-zA-Z0-9._-]+)$/.test(path)) {
    try {
      return res
        .writeHead(200, {
          'Content-Type': path.endsWith('html')
            ? 'text/html'
            : path.endsWith('.css')
              ? 'text/css'
              : 'text/javascript',
        })
        .end(readFileSync(join(site, path)))
    } catch {
      return res.end()
    }
  }
  const m = path.match(/^\/fixture\/(\w+)(\/.*)$/)
  if (m) {
    const value = fixture(m[1], m[2])
    console.log(Date.now(), m[1], m[2])
    if (value !== undefined)
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
  }
  res.writeHead(404).end()
}).listen(21060, '127.0.0.1')
