//go:build linux

package transaction

import (
	"errors"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/update"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func sameUser(pid int) bool {
	info, err := os.Stat(fmt.Sprintf("/proc/%d", pid))
	if err != nil {
		return false
	}
	st := info.Sys().(*syscall.Stat_t)
	return int(st.Uid) == os.Getuid()
}
func checkRootACL(path string) error {
	_, err := unix.Getxattr(path, "system.posix_acl_access", nil)
	if errors.Is(err, unix.ENODATA) || errors.Is(err, unix.ENOTSUP) {
		return nil
	}
	if err == nil {
		return fmt.Errorf("extended ACL on protected path %s", filepath.Base(path))
	}
	return err
}

// POSIX access ACL permissions for named users and groups are bounded by
// the ACL mask, reflected by the group mode bits checked in eligible().
// An inherited default ACL is restricted by the staged file's final mode.
func checkDirectDirectoryACL(string) error { return nil }

// Check the effective mount and syscall restrictions in the transient service.
// systemd can silently ignore unavailable sandbox features on older kernels.
func sandboxProbe(kind string) error {
	if os.Geteuid() == 0 {
		return errors.New("candidate probe must run as the original user")
	}
	exe, err := update.ExecutablePath()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	if filepath.Base(exe) != "previous" || !validID(filepath.Base(dir)) {
		return errors.New("invalid local probe helper")
	}
	owner, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil {
		return err
	}
	for _, p := range []string{owner.HomeDir, filepath.Join(owner.HomeDir, ".pocketctl"), dir} {
		var st unix.Statfs_t
		if err = unix.Statfs(p, &st); err != nil || st.Flags&unix.ST_RDONLY == 0 {
			return errors.New("user data is writable in candidate sandbox")
		}
	}
	fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err == nil {
		unix.Close(fd)
		return errors.New("candidate socket restriction unavailable")
	}
	if !errors.Is(err, unix.EPERM) && !errors.Is(err, unix.EACCES) {
		return err
	}
	candidate := filepath.Join(dir, "candidate")
	argv := []string{candidate, "version"}
	if kind == "protocol" {
		argv = []string{candidate, "daemon", "update-transaction", "protocol-version"}
	} else if kind == "handoff" {
		argv = []string{candidate, "daemon", "update-transaction", "handoff-version"}
	} else if kind != "version" {
		return errors.New("unsupported probe")
	}
	return unix.Exec(candidate, argv, os.Environ())
}

// Atomic replacement cannot silently drop capabilities, labels or access ACLs.
func imageAttributes(path string) error {
	n, err := unix.Listxattr(path, nil)
	if errors.Is(err, unix.ENOTSUP) {
		return nil
	}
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
		if strings.HasPrefix(name, "security.") || strings.HasPrefix(name, "system.posix_acl_") {
			return errors.New("executable has protected metadata")
		}
	}
	return nil
}
