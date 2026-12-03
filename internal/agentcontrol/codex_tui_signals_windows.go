//go:build windows

package agentcontrol

import "os"

func watchTUISignals(*os.Process) func() { return func() {} }
