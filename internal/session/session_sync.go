package session

import "context"

// A local runtime remains available to its native clients even when
// PocketCtl cannot register or control this session.
func (sm *SessionManager) canSyncLocal(id, status string) bool {
	if sm.AdmitLocalSync == nil {
		return true
	}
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
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	if pid > 0 && sm.childPids[pid] {
		return true
	}
	ps := sm.sessions[id]
	return ps != nil && ps.Source == "daemon" && !terminalForUpdate(ps.Status)
}
