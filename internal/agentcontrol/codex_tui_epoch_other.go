//go:build !darwin && !linux

package agentcontrol

func TUIObservationEpoch(string) (string, bool) { return "", false }
func beginTUIObservationLoss(string) func()     { return func() {} }
