//go:build unix

package workspacelite

import (
	"os"
	"syscall"
)

// Hash stable filesystem identities, not content, permissions or modification times.
func dirIdentity(info os.FileInfo) string {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return digest([]uint64{uint64(st.Dev), uint64(st.Ino)})
}
