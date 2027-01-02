//go:build !darwin

package session

import "os/exec"

func pilotWorkspace(host, cwd string) string { return "" }
func pilotConstrain(cmd *exec.Cmd, socket string) (*PilotRoot, error) {
	if PilotEnabled() {
		return nil, ErrPilotDenied
	}
	return nil, nil
}
