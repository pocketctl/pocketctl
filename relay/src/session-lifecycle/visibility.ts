// Parent sessions can keep a child edge until its physical purge finishes.
// A subagent without its own native session remains visible.
export const visibleSubagent = `NOT EXISTS (
  SELECT 1 FROM deleted_sessions d WHERE d.session_id = subagents.agent_id
)`
