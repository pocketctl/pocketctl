package daemon

import (
	"fmt"
	"os"
	"slices"
	"testing"
)

func TestMain(m *testing.M) {
	// A live old-style CLI for TestLegacyStopRecoveryChecksTheActualRuntime.
	if slices.Equal(os.Args, []string{"pocketctl", "daemon", "stop"}) {
		fmt.Println("ready")
		_, _ = os.Stdin.Read(make([]byte, 1))
		return
	}
	runtimeDir, err := os.MkdirTemp("", "pocketctl-daemon-tests-")
	if err != nil {
		panic(err)
	}
	if err := os.Setenv("POCKETCTL_RUNTIME_DIR", runtimeDir); err != nil {
		panic(err)
	}
	code := m.Run()
	_ = os.RemoveAll(runtimeDir)
	os.Exit(code)
}
