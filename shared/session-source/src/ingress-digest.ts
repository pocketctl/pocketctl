import { createHash } from 'node:crypto'

export function legacyIngressDigest(input: string): string {
  // Compatibility lookup for persisted v1 keys. Keep their exact bytes.
  return createHash('md5').update(input).digest('hex').slice(0, 16)
}

export function eventIngressDigests(input: string): [current: string, legacy: string] {
  return [createHash('sha256').update(input).digest('hex').slice(0, 32), legacyIngressDigest(input)]
}

export function subagentUsageDigests(input: string): [current: string, legacy: string] {
  // Preserve the existing CHAR(16) schema. The ~ prefix distinguishes v2
  // from legacy hex keys. Fifteen base64url characters carry 90 digest bits.
  return ['~' + createHash('sha256').update(input).digest('base64url').slice(0, 15), legacyIngressDigest(input)]
}
