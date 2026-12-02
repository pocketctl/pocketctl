type ReadStage = 'memory' | 'inbox' | 'facts'
export type StatisticsTimings = Partial<Record<ReadStage, {
  ms: number
  outcome: 'ok' | 'error'
  sqlstate?: string
}>>

export function sqlState(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined
}

export async function measureRead<T>(stages: StatisticsTimings, stage: ReadStage, read: () => Promise<T>): Promise<T> {
  const start = performance.now()
  try {
    const result = await read()
    stages[stage] = { ms: Math.round(performance.now() - start), outcome: 'ok' }
    return result
  } catch (error) {
    stages[stage] = { ms: Math.round(performance.now() - start), outcome: 'error', sqlstate: sqlState(error) }
    throw error
  }
}
