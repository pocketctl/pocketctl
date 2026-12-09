package session

import "errors"

// Begin the admission before checking the on-disk barrier: once the update
// worker observes a quiet host, every subsequent admission sees its barrier.
func (sm *SessionManager) admitUpdateSensitiveOperation() (func(), error) {
	sm.updateAdmissions.Add(1)
	if sm.UpdateBarrier != nil && sm.UpdateBarrier() {
		sm.updateAdmissions.Add(-1)
		return nil, errors.New("daemon update in progress")
	}
	return func() { sm.updateAdmissions.Add(-1) }, nil
}

func (sm *SessionManager) BusyForDaemonUpdate() bool {
	return sm.updateAdmissions.Load() != 0 || len(sm.ActiveRootSessionIDs()) != 0
}
