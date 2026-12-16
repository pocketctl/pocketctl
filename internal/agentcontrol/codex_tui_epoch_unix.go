//go:build darwin || linux

package agentcontrol

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

var tuiEpochReadMu sync.Mutex

func openTUIEpoch(uri string) (*os.File, error) {
	path, ok := strings.CutPrefix(uri, "unix://")
	if !ok || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, os.ErrInvalid
	}
	f, err := os.OpenFile(path+".tui-epoch", os.O_RDWR|os.O_CREATE|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		return nil, os.ErrInvalid
	}
	return f, nil
}

// TUIObservationEpoch returns false if any launcher is forwarding an
// unobservable mutation. The epoch also changes across a completed blind window.
// The one fixed-size file per native runtime contains no conversation data.
func TUIObservationEpoch(uri string) (epoch string, ok bool) {
	tuiEpochReadMu.Lock()
	defer tuiEpochReadMu.Unlock()
	f, err := openTUIEpoch(uri)
	if err != nil {
		return "", false
	}
	defer func() {
		if err := f.Close(); err != nil {
			epoch, ok = "", false
		}
	}()
	if unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		return "", false
	}
	var buf [17]byte
	n, err := f.ReadAt(buf[:], 0)
	if err != io.EOF || (n != 0 && n != 16) {
		return "", false
	}
	if n == 0 {
		// A fresh or truncated marker gets a new identity. Existing receipts must
		// never compare equal to a deleted/recreated marker.
		if _, err := rand.Read(buf[:16]); err != nil {
			return "", false
		}
		if _, err := f.WriteAt(buf[:16], 0); err != nil {
			return "", false
		}
		n = 16
	}
	return hex.EncodeToString(buf[:n]), true
}

func beginTUIObservationLoss(uri string) func() {
	f, err := openTUIEpoch(uri)
	if err != nil {
		return func() {}
	}
	// Readers take only a brief exclusive lock for a bounded read. Multiple
	// independent launchers may hold overlapping shared locks until forwarding ends.
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		f.Close()
		return func() {}
	}
	// Acquire before writing the token so already-completed receipts remain stable.
	if err := unix.Flock(int(f.Fd()), unix.LOCK_SH); err != nil {
		f.Close()
		return func() {}
	}
	if _, err := f.WriteAt(token[:], 0); err != nil {
		// Keep a malformed epoch ineligible after a failed token write if possible.
		_ = f.Truncate(1)
	}
	return func() { _ = f.Close() }
}
