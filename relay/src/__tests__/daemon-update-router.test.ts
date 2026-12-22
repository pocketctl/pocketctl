import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as jobs from '../daemon-update/jobs.js'
import { Router } from '../router.js'

const host = 'update-test-host'
const owner = 17
const source = 'v1.2.0'
const target = 'v1.3.0'

function openedSocket() {
  const send = vi.fn<(raw: string) => void>()
  return { ws: { readyState: 1, bufferedAmount: 0, send } as unknown as WebSocket, send }
}

function fixture(phase: 'verifying' | 'restored' | 'needs_attention') {
  const pool = new pg.Pool()
  const router = new Router(pool, { durableIngress: { mode: 'off' } })
  const job: jobs.UpdateJob = {
    id: randomUUID(), source_instance: randomUUID(), source_version: source, target_version: target,
    phase, detail: '', finished: false,
  }
  const lookup = vi.spyOn(jobs, 'latestJob').mockResolvedValue(job)
  const record = vi.spyOn(jobs, 'applyReceipt').mockResolvedValue(undefined)
  let generation = 0

  // Start at the registration boundary. Dispatch, challenge generation, socket sends and
  // receipt validation use the production router. The database contract has separate PG tests.
  function connect(version: string, instance: string) {
    const { ws, send } = openedSocket()
    const startedAt = ++generation
    const registration = randomUUID()
    const previous = router['daemons'].get(host)
    clearTimeout(previous?.updatePoll)
    router['daemons'].set(host, {
      daemonId: host, hostname: host, agents: [], collaborationCapabilities: [], userId: owner,
      supportsDaemonUpdate: true, ws, startedAt, version, registrationId: registration,
      updateInstance: instance, lastHeartbeatAt: Date.now(), tokenJti: randomUUID(),
    })
    router['daemonSeq'].set(host, {
      startedAt, persistedHigh: 0, pending: new Set(), effects: new Map(), draining: false,
      inflight: new Set(), baselineSet: true, accepting: true,
    })
    router['authLeases'].confirm(registration)

    async function command() {
      const index = send.mock.calls.length
      router.dispatchDaemonUpdate(host, owner)
      await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(index))
      return JSON.parse(send.mock.calls[index][0]) as { type: string; request_id: string; update_challenge?: string }
    }
    function receipt(terminal: 'succeeded' | 'rolled_back', challenge?: string, id = job.id) {
      const msg = { type: 'daemon_update_status', request_id: id, target_version: target, phase: terminal, update_challenge: challenge }
      router.handleDaemonMessage(host, msg, ws, startedAt)
      return msg
    }
    return { registration, command, receipt }
  }

  return { pool, router, lookup, record, job, connect }
}

afterEach(() => vi.restoreAllMocks())

describe('daemon update terminal receipts', () => {
  it('rechecks only a restored runtime with a fresh socket challenge', async () => {
    const {pool,router,job,record,connect} = fixture('needs_attention')
    try {
      job.detail='restored_service_unhealthy'
      const old=connect(source,randomUUID())
      const command=await old.command()
      expect(command.type).toBe('daemon_update_confirm')
      const current=connect(source,randomUUID())
      const fresh=await current.command()
      expect(fresh.update_challenge).toMatch(jobs.uuid)
      current.receipt('rolled_back',command.update_challenge)
      current.receipt('succeeded',fresh.update_challenge)
      expect(record).not.toHaveBeenCalled()
      current.receipt('rolled_back',fresh.update_challenge)
      expect(record.mock.calls[0]?.[5]).toBe(true)
    } finally {router.stop(); await pool.end()}
  })

  it.each([
    { phase: 'verifying', terminal: 'succeeded', version: target, otherVersion: source, otherTerminal: 'rolled_back' },
    { phase: 'restored', terminal: 'rolled_back', version: source, otherVersion: target, otherTerminal: 'succeeded' },
  ] as const)('binds $terminal to the challenge on the current eligible socket', async outcome => {
    const { pool, router, lookup, record, job, connect } = fixture(outcome.phase)
    try {
      for (const [version, instance] of [
        [outcome.version, job.source_instance], // Original process, even with the expected version
        [outcome.otherVersion, randomUUID()],  // New process running the wrong version
      ]) {
        const ineligible = connect(version, instance)
        const command = await ineligible.command()
        expect(command.type).toBe('daemon_update')
        expect(command.update_challenge).toBeUndefined()
        ineligible.receipt(outcome.terminal)
      }
      expect(record).not.toHaveBeenCalled()

      const instance = randomUUID()
      const previous = connect(outcome.version, instance)
      const oldCommand = await previous.command()
      expect(oldCommand.type).toBe('daemon_update_confirm')
      expect(oldCommand.update_challenge).toMatch(jobs.uuid)

      // The same installed runtime reconnects on a new authenticated socket.
      const current = connect(outcome.version, instance)
      current.receipt(outcome.terminal, oldCommand.update_challenge)
      const issued = await current.command()
      expect(lookup).toHaveBeenLastCalledWith(pool, host, owner, true, current.registration)
      expect(issued).toMatchObject({ type: 'daemon_update_confirm', request_id: job.id })
      expect(issued.update_challenge).toMatch(jobs.uuid)
      expect(issued.update_challenge).not.toBe(oldCommand.update_challenge)
      expect((await current.command()).update_challenge).toBe(issued.update_challenge)

      previous.receipt(outcome.terminal, oldCommand.update_challenge)
      previous.receipt(outcome.terminal, issued.update_challenge)
      current.receipt(outcome.terminal)
      current.receipt(outcome.terminal, randomUUID())
      current.receipt(outcome.terminal, oldCommand.update_challenge)
      current.receipt(outcome.terminal, issued.update_challenge, randomUUID())
      current.receipt(outcome.otherTerminal, issued.update_challenge)
      expect(record).not.toHaveBeenCalled()

      const reply = current.receipt(outcome.terminal, issued.update_challenge)
      expect(record).toHaveBeenCalledExactlyOnceWith(pool, host, owner, {
        version: outcome.version, instance, registration: current.registration,
      }, reply, false)
    } finally {
      router.stop()
      await pool.end()
    }
  })
})
