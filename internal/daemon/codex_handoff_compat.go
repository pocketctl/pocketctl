package daemon

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/pocketctl/pocketctl/internal/platform"
)

// The delimiters make this declaration identifiable in stripped official
// executables. The reader itself references it when accepting newer handoffs.
const codexReaderDeclaration = "\x00PocketCtl reader: codex-terminal-handoff-v2\x00"

func CodexTerminalReader() string { return strings.Trim(codexReaderDeclaration, "\x00") }

var homeTerminalState = regexp.MustCompile(`^codex-home-[a-f0-9]{24}\.state(\.draining(\.[1-9][0-9]*)?)?$`)
var primaryTerminalState = regexp.MustCompile(`^codex-app-server\.state(\.draining(\.[1-9][0-9]*)?)?$`)

// Only inspect the terminal registry. Private project / Team handoffs and
// editor backups have separate ownership and cannot require this capability.
func NeedsCodexTerminalReader(dir string) (bool, error) {
	for _, scope := range []struct {
		dir  string
		name *regexp.Regexp
	}{{dir, primaryTerminalState}, {filepath.Join(dir, "codex-home-runtimes"), homeTerminalState}} {
		entries, err := os.ReadDir(scope.dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		for _, e := range entries {
			if !scope.name.MatchString(e.Name()) {
				continue
			}
			state, err := ReadCodexAppServerStateAt(filepath.Join(scope.dir, e.Name()))
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return false, err
			}
			if state.PrivateStdio {
				continue
			}
			if len(state.PendingTransfers) > 0 {
				return true, nil
			}
			if !liveCodexHandoff(state) {
				continue
			}
			if state.RequiredReader != "" || strings.Contains(e.Name(), ".draining.") || len(state.ReleasedThreads) > 0 || state.GenerationFloor > state.Generation {
				return true, nil
			}
			// The content-addressed reference is part of the active TUI's
			// reconnect contract even during the first generation's lifetime.
			if state.CodexHomeID != "" && filepath.Base(state.CodexHomeID) == state.CodexHomeID && state.CodexHomeID != ".." {
				ref := filepath.Join(dir, "codex-terminal-clients", state.CodexHomeID, fmt.Sprint(state.Generation), "release.ref")
				if _, err := os.Lstat(ref); err == nil {
					return true, nil
				} else if !errors.Is(err, os.ErrNotExist) {
					return false, err
				}
			}
		}
	}
	return false, nil
}

func liveCodexHandoff(state *CodexAppServerState) bool {
	if state.PID <= 0 || !platform.NewProcessController().IsAlive(state.PID) {
		return false
	}
	// A legacy record has no birth token to rule out ownership of a live PID.
	if state.ProcessStartIdentity == "" {
		return true
	}
	birth, err := platform.ProcessStartIdentity(state.PID)
	return err != nil || birth == state.ProcessStartIdentity
}
