//go:build !windows

package agentcontrol

import (
	"os"
	"os/signal"
	"syscall"
)

// The TTY already sends SIGINT to the whole foreground process group. Keep
// the forwarding launcher alive while Codex interprets Ctrl-C. Direct shutdown
// signals must also reach a child when only the launcher PID was addressed.
func watchTUISignals(child *os.Process) func() {
	ch := make(chan os.Signal, 4)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	done := make(chan struct{})
	go func() {
		for {
			select {
			case s := <-ch:
				if s != syscall.SIGINT {
					_ = child.Signal(s)
				}
			case <-done:
				return
			}
		}
	}()
	return func() { signal.Stop(ch); close(done) }
}
