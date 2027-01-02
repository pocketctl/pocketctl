// A rejected router promise may follow a successful write to the daemon.
// Never translate it into a terminal failure, or replay the command.
export async function handleClientFrame(
  socket: { readyState: number; send(data: string): void },
  requestId: unknown,
  route: () => Promise<void> | void,
): Promise<void> {
  try {
    await route()
  } catch {
    console.error('[ws] client command result unknown')
    if (socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify({
        type: 'error', code: 'result_unknown', retryable: false,
        request_id: typeof requestId === 'string' && requestId.length <= 256 ? requestId : undefined,
      }))
    } catch {
      // A closing socket cannot receive the response. The original ID remains authoritative.
    }
  }
}
