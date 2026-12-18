package session

import "context"

// The native server may publish a rollout before Start returns its ID. Wait
// for ownership to be recorded before asking Relay for a second, local slot.
// Never hold sm.mu across a native RPC or wait for starts that arrived later.
func (sm *SessionManager) beginRemoteStart() func() {
	done := make(chan struct{})
	sm.mu.Lock()
	if sm.remoteStarts == nil {
		sm.remoteStarts = make(map[chan struct{}]struct{})
	}
	sm.remoteStarts[done] = struct{}{}
	sm.mu.Unlock()
	return func() {
		sm.mu.Lock()
		delete(sm.remoteStarts, done)
		close(done)
		sm.mu.Unlock()
	}
}

func (sm *SessionManager) waitForRemoteStart(id string) {
	sm.mu.RLock()
	if sm.sessions[id] != nil || len(sm.remoteStarts) == 0 {
		sm.mu.RUnlock()
		return
	}
	pending := make([]chan struct{}, 0, len(sm.remoteStarts))
	for done := range sm.remoteStarts {
		pending = append(pending, done)
	}
	sm.mu.RUnlock()
	for _, done := range pending {
		<-done
	}
}

// A local runtime remains available to its native clients even when
// PocketCtl cannot register or control this session.
func (sm *SessionManager) canSyncLocal(id, status string) bool {
	if sm.AdmitLocalSync == nil {
		return true
	}
	sm.waitForRemoteStart(id)
	sm.mu.RLock()
	ps := sm.sessions[id]
	remote := ps != nil && ps.Source == "daemon"
	sm.mu.RUnlock()
	return remote || sm.AdmitLocalSync(context.Background(), id, status)
}

// IsLocalSyncSession is also used for output that races the discovery event.
func (sm *SessionManager) IsLocalSyncSession(id string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps := sm.sessions[id]
	return ps != nil && (ps.Source == "terminal" || ps.Source == "observer")
}

func (sm *SessionManager) DetachLocalSync(id string) bool {
	sm.mu.Lock()
	changed := false
	defer func() {
		sm.mu.Unlock()
		if changed && sm.OnStateChanged != nil {
			sm.OnStateChanged()
		}
	}()
	ps := sm.sessions[id]
	// ZCode's read-only observer does not own a ProcessState. Relay verifies
	// ownership and the native session origin before sending this command.
	if ps == nil {
		return true
	}
	if (ps.Source != "terminal" && ps.Source != "observer") || ps.Cmd != nil || ps.PTY != nil || sm.resumeProcesses[id] != nil {
		return false
	}
	if ps.Tailer != nil {
		ps.Tailer.Pause()
	}
	delete(sm.sessions, id)
	changed = true
	key := normalizeCwd(ps.Cwd)
	if set := sm.cwdSessions[key]; set != nil {
		delete(set, id)
		if len(set) == 0 {
			delete(sm.cwdSessions, key)
		}
	}
	return true
}

func (sm *SessionManager) IsDaemonChild(id string, pid int) bool {
	sm.waitForRemoteStart(id)
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	if pid > 0 && sm.childPids[pid] {
		return true
	}
	ps := sm.sessions[id]
	return ps != nil && ps.Source == "daemon" && !terminalForUpdate(ps.Status)
}
