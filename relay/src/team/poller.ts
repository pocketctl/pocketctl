// Notifications only shorten a wait. The durable tables stay authoritative
// through a lost notification, listener failure, or mixed-version rollout.
export class TeamPoller {
  private timer?: ReturnType<typeof setTimeout>
  private inFlight?: Promise<void>
  private running = false
  private pending = false
  private delay: number
  private earliest = 0

  constructor(
    private readonly name: string,
    private readonly poll: () => Promise<number>,
    private readonly intervalMs: number,
    private readonly maxIdleMs: number,
  ) { this.delay = intervalMs }

  start() {
    if (this.running) return
    this.running = true
    this.earliest = 0
    this.wake()
  }

  wake() {
    if (!this.running || this.pending) return
    this.pending = true
    this.delay = this.intervalMs
    if (!this.inFlight) this.schedule()
  }

  async stop() {
    this.running = false
    this.pending = false
    clearTimeout(this.timer)
    this.timer = undefined
    await this.inFlight
  }

  private schedule() {
    if (!this.running) return
    clearTimeout(this.timer)
    // Never turn a stream of NOTIFYs into one database poll per frame.
    const wait = this.pending ? Math.max(0, this.earliest - Date.now()) : this.delay
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.pending = false
      this.earliest = Date.now() + this.intervalMs
      this.inFlight = this.run().finally(() => {
        this.inFlight = undefined
        this.schedule()
      })
    }, wait)
    this.timer.unref?.()
  }

  private async run() {
    try {
      if (await this.poll() > 0 || this.pending) {
        this.delay = this.intervalMs
        return
      }
    } catch (error) {
      console.error(`[team-${this.name}] poll deferred`, {code:(error as {code?:string})?.code ?? 'poll_failed'})
    }
    this.delay = Math.min(this.delay * 2, this.maxIdleMs)
  }
}
