/** Called only after schema, accounting and required workers have initialized. */
export async function finishDatabaseStartup(deps: {
  isShuttingDown(): boolean
  markReady(): void
  repairMetadata(): Promise<unknown>
  reportMetadataError(error: unknown): void
}): Promise<void> {
  if (deps.isShuttingDown()) return
  deps.markReady()
  // Missing historical model/effort is a display projection, not an accounting
  // or schema prerequisite. Its event scan may hit the statement timeout.
  // Catch both synchronous and asynchronous failures outside the ready gate.
  void Promise.resolve().then(() => {
    if (!deps.isShuttingDown()) return deps.repairMetadata()
  }).catch(deps.reportMetadataError)
}

// A normal launch owns its port. The production switch starts the matching
// systemd socket and service together, leaving new connections in the kernel
// backlog until the schema and required workers are ready.
export function inheritedRelayListener(env: NodeJS.ProcessEnv, host: string, port: number) {
  if (!env.LISTEN_FDS) return undefined
  if (env.LISTEN_PID !== String(process.pid) || env.LISTEN_FDS !== '1' ||
      host !== '127.0.0.1' || env.LISTEN_FDNAMES !== 'pocketctl-relay-' + port) {
    throw new Error('Unexpected Relay activation socket')
  }
  return { fd: 3, host }
}
