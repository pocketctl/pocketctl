//go:build darwin || linux

package sessionfile

import (
	"io"
	"os"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const supportedOS = true

// Start at / and walk even the authorized root with O_NOFOLLOW. A directory
// swapped for a symlink after policy evaluation must never redirect a read.
func readSource(r record, limit int, started time.Time, retry bool) ([]byte, string) {
	if r.Root == "/" || !strings.HasPrefix(r.Root, "/") || !safePath(r.Relative) {
		return nil, "unsafe"
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, "unsafe"
	}
	defer func() { _ = unix.Close(fd) }()
	parts := strings.Split(strings.TrimPrefix(r.Root, "/")+"/"+r.Relative, "/")
	for _, segment := range parts[:len(parts)-1] {
		if segment == "" || segment == "." || segment == ".." {
			return nil, "unsafe"
		}
		next, err := unix.Openat(fd, segment, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
		if err != nil {
			return nil, "unsafe"
		}
		_ = unix.Close(fd)
		fd = next
	}
	name := parts[len(parts)-1]
	var check unix.Stat_t
	if unix.Fstatat(fd, name, &check, unix.AT_SYMLINK_NOFOLLOW) != nil || check.Mode&unix.S_IFMT != unix.S_IFREG || check.Nlink != 1 {
		return nil, "unsafe"
	}
	opened, err := unix.Openat(fd, name, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY, 0)
	if err != nil {
		return nil, "unsafe"
	}
	file := os.NewFile(uintptr(opened), "session-file")
	defer file.Close()
	var before, after unix.Stat_t
	if unix.Fstat(opened, &before) != nil || before.Mode&unix.S_IFMT != unix.S_IFREG || before.Nlink != 1 || before.Dev != check.Dev || before.Ino != check.Ino {
		return nil, "unsafe"
	}
	if before.Size > int64(limit) {
		return nil, "too_large"
	}
	if before.Size < 1 {
		return nil, "unsupported"
	}
	stamp := time.Unix(before.Mtim.Unix())
	// Native rollout stamps have millisecond precision. Refuse a subsequent
	// unconfirmed write before the first delayed worker read. Retries also
	// require the exact raw content digest saved at generation time.
	if !retry && (stamp.Before(started) || stamp.After(r.At.Add(time.Millisecond))) {
		return nil, "changed"
	}
	b := make([]byte, before.Size)
	if _, err = io.ReadFull(file, b); err != nil {
		return nil, "changed"
	}
	if unix.Fstat(opened, &after) != nil || after.Size != before.Size || after.Mtim != before.Mtim || after.Ctim != before.Ctim || after.Nlink != 1 ||
		unix.Fstatat(fd, name, &check, unix.AT_SYMLINK_NOFOLLOW) != nil || check.Dev != before.Dev || check.Ino != before.Ino {
		return nil, "changed"
	}
	return b, ""
}
