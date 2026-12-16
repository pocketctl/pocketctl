//go:build !linux && !darwin

package session

type DaemonHandoff struct{}

func (*DaemonHandoff) Restore(*SessionManager) error { return nil }
