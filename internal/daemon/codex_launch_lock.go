package daemon

import (
	"fmt"
	"os"
	"path/filepath"
)

// Ordinary acquires share the lock. Only an update to an image lacking the
// new reader needs exclusive access while it checks and replaces that image.
func LockCodexTerminalUpdate(dir string, exclusive bool) (func(), error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "codex-terminal-update.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := lockCodexUpdateFile(f, exclusive); err != nil {
		f.Close()
		return nil, fmt.Errorf("Codex terminal acquire or daemon update in progress, retry: %w", err)
	}
	return func() { f.Close() }, nil
}
