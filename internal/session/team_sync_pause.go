package session

import "github.com/pocketctl/pocketctl/internal/protocol"

// TeamIdle only approves a host-owned native thread after its turn has ended.
// A detached or unavailable process must never be taken as proof of idleness.
func (sm *SessionManager) TeamIdle(id, bindingID, callID string) bool {
	if id == "" || bindingID == "" || callID == "" {
		return false
	}
	sm.collaborationMu.Lock()
	defer sm.collaborationMu.Unlock()
	if sm.collaborationPreparing[bindingID] != "" {
		return false
	}
	b, ok := sm.collaborationBindings[bindingID]
	if (!ok || b.NativeSessionID != id) && sm.collaborationCalls[callID] != id {
		return false
	}
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	p := sm.sessions[id]
	return p != nil && (p.Status == protocol.StatusIdle || p.Status == protocol.StatusCompleted)
}
