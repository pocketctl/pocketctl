import { describe, expect, test, vi } from 'vitest'
import { finishDatabaseStartup, inheritedRelayListener } from '../startup-readiness.js'

describe('database startup readiness', () => {
  test('slow optional metadata repair never holds readiness or startup completion', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const markReady = vi.fn(), reportMetadataError = vi.fn()
    const repairMetadata = vi.fn(() => pending)
    let completed = false
    const startup = finishDatabaseStartup({ isShuttingDown: () => false, markReady, repairMetadata, reportMetadataError }).then(() => { completed = true })
    await new Promise(resolve => setImmediate(resolve))
    try { expect(markReady).toHaveBeenCalledOnce(); expect(completed).toBe(true) }
    finally { release(); await startup }
  })
  test('optional repair failure is reported without revoking readiness', async () => {
    const error = new Error('statement timeout'), markReady = vi.fn(), reportMetadataError = vi.fn()
    await finishDatabaseStartup({ isShuttingDown: () => false, markReady, repairMetadata: async () => { throw error }, reportMetadataError })
    await new Promise(resolve => setImmediate(resolve))
    expect(markReady).toHaveBeenCalledOnce(); expect(reportMetadataError).toHaveBeenCalledWith(error)
  })
  test('shutdown neither marks ready nor starts historical repair', async () => {
    const markReady = vi.fn(), repairMetadata = vi.fn()
    await finishDatabaseStartup({ isShuttingDown: () => true, markReady, repairMetadata, reportMetadataError: vi.fn() })
    expect(markReady).not.toHaveBeenCalled(); expect(repairMetadata).not.toHaveBeenCalled()
  })
})

describe('Relay deployment listener', () => {
  const env = {LISTEN_PID: String(process.pid), LISTEN_FDS:'1', LISTEN_FDNAMES:'pocketctl-relay-8080'}
  test('a plain launch binds its own configured address', () => {
    expect(inheritedRelayListener({}, '0.0.0.0', 8080)).toBeUndefined()
  })
  test('only accepts the explicitly named loopback listener for this process and configured port', () => {
    expect(inheritedRelayListener(env, '127.0.0.1', 8080)).toEqual({fd:3, host:'127.0.0.1'})
    for (const override of [{LISTEN_PID:'0'}, {LISTEN_FDS:'2'}, {LISTEN_FDNAMES:'other'}]) {
      expect(() => inheritedRelayListener({...env,...override}, '127.0.0.1', 8080)).toThrow()
    }
    expect(() => inheritedRelayListener(env, '0.0.0.0', 8080)).toThrow()
    expect(() => inheritedRelayListener(env, '127.0.0.1', 8081)).toThrow()
  })
})
