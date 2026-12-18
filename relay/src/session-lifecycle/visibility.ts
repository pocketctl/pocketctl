// Parent sessions can keep a child edge until its physical purge finishes.
// A subagent without its own native session remains visible.
export const visibleSubagent = `NOT EXISTS (
  SELECT 1 FROM deleted_sessions d WHERE d.session_id = subagents.agent_id
)`

// Reversible. A subsequent live discovery clears the exit reason, and even
// late business activity must be visible before the next discovery arrives.
export const visibleDesktopSession = (s: 's' | 'sessions') => `(
  ${s}.exit_reason IS DISTINCT FROM 'empty_codex_desktop'
  OR ${s}.agent_type IS DISTINCT FROM 'codex-desktop'
  OR ${s}.source IS DISTINCT FROM 'observer'
  OR ${s}.status IS DISTINCT FROM 'completed'
  OR ${s}.last_business_activity_at IS NOT NULL
)`
