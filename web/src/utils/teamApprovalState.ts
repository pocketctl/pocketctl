import type { TeamApprovalState } from '../types/team'

const stateKeys: Record<TeamApprovalState, string> = {
  pending: 'workspace.approval_pending',
  submitting: 'attention.state_submitting',
  unknown: 'workspace.approval_unknown',
  allowed: 'workspace.approval_allowed',
  rejected: 'workspace.approval_rejected',
  timed_out: 'workspace.approval_timed_out',
  expired: 'attention.state_expired',
  resolved: 'attention.state_resolved',
}

export function teamApprovalStateKey(state: TeamApprovalState): string {
  return stateKeys[state] ?? 'workspace.approval_unknown'
}
