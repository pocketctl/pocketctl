import { expect, it, vi } from 'vitest'
import { boardSource, type Grant } from './source'
import { rows } from './model'

const root = { session_id: 'main', daemon_id: 'host', board_row: '41', source: 'terminal', title: 'private' }
const page = { userId: 1, revision: 'r', has_more: false, sessions: [root] }
const request = vi.fn()
vi.mock('../services/sessionOrganization', () => ({ organizationRequest: () => request() }))
vi.mock('../services/teamClient', () => ({
  listTeamTasks: async () => [{ id: 'task', team_id: 'team', session_ids: [] }],
  listTeamSessions: async () => [],
  listTeamMembers: async () => [],
}))
vi.mock('../services/teamPlanClient', () => ({ getTaskPlanExecution: async () => undefined }))

function fixture() {
  const grant: Grant = {
    userId: 1,
    allow: ['board.read'],
    revision: 'r',
    teams: [],
    hosts: ['host'],
    personal: false,
    personalBoard: true,
    personalBoardKey: 'first',
    personalBoardExpiresAt: Date.now() + 30000,
  }
  request.mockReset().mockResolvedValue(page)
  const timing = vi.fn().mockRejectedValue({ status: 404 })
  const actor = vi.fn(() => 1)
  const authorize = vi.fn(async () => grant)
  return {
    grant,
    actor,
    authorize,
    timing,
    source: boardSource(authorize, actor, { personalTiming: timing, timing }),
  }
}

it('keeps missing personal measurements unknown only on a revalidated root', async () => {
  const { source } = fixture()
  const snapshot = await source.read()
  expect(snapshot.gaps).toContain('time')
  expect(rows(snapshot)[0].tokens).toBeUndefined()
  request.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, sessions: [] })
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
})

it('does not soften a Team timing denial in mixed scope', async () => {
  const { source, grant, timing } = fixture()
  grant.teams = [{ id: 'team', stats: true }]
  await expect(source.read()).rejects.toMatchObject({ status: 404 })
  expect(timing).toHaveBeenCalledWith('team', 'task')
})

it('rejects a changed grant key or login during metering even at the same revision', async () => {
  const { source, actor, grant, authorize } = fixture()
  authorize.mockResolvedValueOnce(grant).mockResolvedValueOnce({ ...grant, personalBoardKey: 'other' })
  await expect(source.read()).rejects.toMatchObject({ status: 409 })
  actor.mockReturnValueOnce(1).mockReturnValue(2)
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
})

it('drops wrong owners, hosts, sources and rows before opening a session', async () => {
  const { source, timing } = fixture()
  for (const response of [
    { ...page, userId: 2 },
    ...[{ daemon_id: 'third' }, { source: 'observer' }, { board_row: 41 }].map((change) => ({
      ...page,
      sessions: [{ ...root, ...change }],
    })),
  ]) {
    request.mockResolvedValueOnce(response)
    await expect(source.read()).rejects.toMatchObject({ status: 403 })
  }
  expect(timing).not.toHaveBeenCalled()
  expect(await source.session('main', undefined, 'host', '42')).toBe(false)
})
