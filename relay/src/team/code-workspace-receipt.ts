interface FrozenCodeInput {
  step_id: string
  attempt_id: string
  submission_id: string
}

interface ConflictPath {
  path: string
  inputs: FrozenCodeInput[]
  attribution: 'single' | 'ambiguous' | 'unknown'
}

interface PublicConflict {
  paths: ConflictPath[]
  truncated: boolean
}

interface Scope {
  attempt_id: string
  generation: string
  code_workspace: { kind: string; paths: string[] }
  frozen_inputs: FrozenCodeInput[]
}

interface WorkspaceReceipt {
  phase: 'prepared' | 'prepare_failed'
  conflict: PublicConflict | null
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function publicPath(path: unknown, roots: string[]): path is string {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 512 || /[\\\p{Cc}\p{Cf}\p{Cs}]/u.test(path)) return false
  const parts = path.toLowerCase().split('/')
  return parts.every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git' && !part.startsWith('.pocketctl'))
    && roots.some(root => path === root || path.startsWith(root + '/'))
}

// Only canonical frozen step identities enter the member-facing record. The
// daemon supplies Git's candidate submission IDs and repository-relative paths.
export function workspaceReceipt(value: unknown, scope: Scope, status: string): WorkspaceReceipt | null {
  if (!object(value) || value.attempt_id !== scope.attempt_id || value.lease_generation !== String(scope.generation)) return null
  if (status === 'accepted' && value.phase === 'prepared' && value.conflict == null) return { phase: 'prepared', conflict: null }
  if (status !== 'rejected' || value.phase !== 'prepare_failed') return null
  if (value.conflict == null) return { phase: 'prepare_failed', conflict: null }

  const conflict = value.conflict
  if (scope.code_workspace.kind !== 'merge' || !object(conflict) || typeof conflict.truncated !== 'boolean'
      || !Array.isArray(conflict.paths) || conflict.paths.length > 32 || (!conflict.paths.length && !conflict.truncated)) return null
  const paths: ConflictPath[] = []
  const seenPaths = new Set<string>()
  for (const entry of conflict.paths) {
    if (!object(entry) || !publicPath(entry.path, scope.code_workspace.paths) || seenPaths.has(entry.path)
        || !Array.isArray(entry.submission_ids) || entry.submission_ids.length > scope.frozen_inputs.length) return null
    seenPaths.add(entry.path)
    const ids = new Set(entry.submission_ids)
    const inputs = scope.frozen_inputs
      .filter(input => ids.has(input.submission_id))
      .map(({ step_id, attempt_id, submission_id }) => ({ step_id, attempt_id, submission_id }))
    if (ids.size !== entry.submission_ids.length || inputs.length !== ids.size) return null
    const attribution = inputs.length === 0 ? 'unknown' : inputs.length === 1 ? 'single' : 'ambiguous'
    paths.push({ path: entry.path, inputs, attribution })
  }
  return { phase: 'prepare_failed', conflict: { paths, truncated: conflict.truncated } }
}
