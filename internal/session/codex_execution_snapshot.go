package session

import (
	"crypto/sha256"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// AttachExecutionSnapshot only answers a correlated read. A thread ID, a
// heartbeat and a replayed turn_status are all insufficient on their own.
func (sm *SessionManager) AttachExecutionSnapshot(e *protocol.DaemonEvent) {
	if e.Type != "session_meta" || e.RequestID == "" || e.ControlMode != protocol.ControlManaged {
		return
	}
	id := e.SessionID
	backend := func() *CodexAppServerBackend {
		sm.mu.RLock()
		defer sm.mu.RUnlock()
		state := sm.sessions[id]
		if state == nil || state.Agent != adapter.AgentCodex || state.ControlMode != protocol.ControlManaged {
			return nil
		}
		b, _ := state.Backend.(*CodexAppServerBackend)
		return b
	}
	b := backend()
	if b == nil || b.coord == nil || b.client == nil {
		return
	}
	c := b.coord
	c.mu.Lock()
	runtime := c.runtime
	if runtime == nil || runtime.Client != b.client || c.generation != b.generation || c.shuttingDown {
		c.mu.Unlock()
		return
	}
	pid, birth := runtime.PID, runtime.ProcessStartIdentity
	c.mu.Unlock()
	turn := c.currentTurn(id)
	if pid <= 0 || !codexProcessBirthMatches(pid, birth) || backend() != b || !b.inputRuntimeCurrent() ||
		c.currentTurn(id) != turn || c.transferBlocked(id) {
		return
	}
	// Never send PID, endpoint, Home or process-start metadata to the client.
	e.RecoveryInstance = fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s\x00%d\x00%s", id, pid, birth))))
	e.RecoveryTurn = turn
}
