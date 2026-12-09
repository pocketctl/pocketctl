//go:build darwin

package transaction

import (
	"errors"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func sameUser(pid int) bool {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	return err == nil && k.Proc.P_pid == int32(pid) && int(k.Eproc.Ucred.Uid) == os.Getuid()
}
func checkRootACL(path string) error {
	out, err := run("/bin/ls", "-lde", path)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(out, "\n")[1:] {
		if strings.Contains(line, " allow ") {
			return errors.New("extended allow ACL on protected path")
		}
	}
	return nil
}

// Darwin ACL grants are independent of the displayed POSIX mode bits.
// Standard home directories may carry a deny-delete entry. Read/search
// grants and inheritance markers confer no control over the installed name.
func checkDirectDirectoryACL(path string) error {
	out, err := run("/bin/ls", "-lde", path)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(out, "\n")[1:] {
		_, grants, allowed := strings.Cut(line, " allow ")
		if !allowed {
			continue
		}
		for _, right := range strings.FieldsFunc(grants, func(r rune) bool { return r == ',' || r == ' ' }) {
			switch right {
			case "read", "list", "search", "execute", "readattr", "readextattr", "readsecurity", "synchronize",
				"file_inherit", "directory_inherit", "limit_inherit", "only_inherit", "inherited":
			default:
				return errors.New("directory ACL permits changes to the executable path")
			}
		}
	}
	return nil
}

func sandboxProbe(string) error { return errors.New("Linux sandbox entry") }

func imageAttributes(path string) error {
	out, err := run("/bin/ls", "-lde", path)
	if err != nil {
		return err
	}
	if len(strings.Split(out, "\n")) != 1 {
		return errors.New("executable has an extended ACL")
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if fi.Sys().(*syscall.Stat_t).Flags != 0 {
		return errors.New("executable has custom file flags")
	}
	n, err := unix.Listxattr(path, nil)
	if err != nil || n == 0 {
		return err
	}
	if n > 1<<20 {
		return errors.New("unsupported executable metadata")
	}
	buf := make([]byte, n)
	n, err = unix.Listxattr(path, buf)
	if err != nil {
		return err
	}
	for _, name := range strings.Split(string(buf[:n]), "\x00") {
		switch name {
		case "com.apple.quarantine", "com.apple.macl":
			return errors.New("executable has protected metadata")
		}
	}
	return nil
}
