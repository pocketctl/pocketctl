import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { TeamPoller } from '../team/poller.js'

describe('Team polling', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  test('backs off empty reads, caps fallback latency and coalesces bursts without delaying a wake', async () => {
    const poll = vi.fn(async () => 0)
    const job = new TeamPoller('test',poll,250,2000)
    job.start()
    job.start()
    await vi.advanceTimersByTimeAsync(5500)
    expect(poll).toHaveBeenCalledTimes(5) // 0, 500, 1500, 3500, 5500
    await vi.advanceTimersByTimeAsync(300)
    job.wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(poll).toHaveBeenCalledTimes(6)
    for (let i=0; i<100; i++) {
      job.wake()
      await vi.advanceTimersByTimeAsync(2)
    }
    expect(poll).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(50)
    expect(poll).toHaveBeenCalledTimes(7)
    await job.stop()
    job.wake()
    await vi.advanceTimersByTimeAsync(4000)
    expect(poll).toHaveBeenCalledTimes(7)
  })

  test('remembers a wake during a slow read and drains the last read on shutdown', async () => {
    let finish!: (rows:number) => void
    const poll = vi.fn(() => new Promise<number>(resolve => { finish = resolve }))
    const job = new TeamPoller('test',poll,250,2000)
    job.start()
    await vi.advanceTimersByTimeAsync(0)
    job.wake()
    job.wake()
    await vi.advanceTimersByTimeAsync(2000)
    expect(poll).toHaveBeenCalledTimes(1)
    finish(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(poll).toHaveBeenCalledTimes(2)
    job.wake()
    const stopped = vi.fn()
    const stop = job.stop().then(stopped)
    await vi.advanceTimersByTimeAsync(4000)
    expect(stopped).not.toHaveBeenCalled()
    finish(1)
    await stop
    expect(vi.getTimerCount()).toBe(0)
  })

  test('polls actively after work and recovers from a transient error without a notification', async () => {
    vi.spyOn(console,'error').mockImplementation(() => {})
    const poll = vi.fn(async () => 1).mockRejectedValueOnce(new Error('no connection'))
    const job = new TeamPoller('test',poll,250,2000)
    job.start()
    await vi.advanceTimersByTimeAsync(750)
    expect(poll).toHaveBeenCalledTimes(3)
    await job.stop()
  })
})
