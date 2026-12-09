//go:build darwin || linux

package transaction

import (
	"os"
	"strconv"
	"strings"
	"syscall"
)

func mappedVnode(out, path string, info os.FileInfo) bool {
	st := info.Sys().(*syscall.Stat_t)
	ino, dev := uint64(0), uint64(0)
	name := ""
	match := func() bool { return name == path && ino == uint64(st.Ino) && dev == uint64(st.Dev) }
	for _, line := range strings.Split(out, "\n") {
		if len(line) < 2 {
			continue
		}
		switch line[0] {
		case 'f':
			if match() {
				return true
			}
			ino, dev, name = 0, 0, ""
		case 'i':
			ino, _ = strconv.ParseUint(line[1:], 10, 64)
		case 'D':
			dev, _ = strconv.ParseUint(line[1:], 0, 64)
		case 'n':
			name = line[1:]
		}
	}
	return match()
}
