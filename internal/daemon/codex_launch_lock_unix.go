//go:build !windows

package daemon

import (
	"os"

	"golang.org/x/sys/unix"
)

func lockCodexUpdateFile(f *os.File, exclusive bool) error {
	mode := unix.LOCK_SH
	if exclusive {
		mode = unix.LOCK_EX
	}
	return unix.Flock(int(f.Fd()), mode|unix.LOCK_NB)
}
