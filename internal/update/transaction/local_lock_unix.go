//go:build linux || darwin

package transaction

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"

	"github.com/pocketctl/pocketctl/internal/update"
	"golang.org/x/sys/unix"
)

func noRelease() {}
func localLease(base string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(base, "local-install.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
func activeJournal(base string) (bool, error) {
	entries, err := os.ReadDir(base)
	if err != nil {
		return false, err
	}
	for _, e := range entries {
		if !e.IsDir() || !validID(e.Name()) {
			continue
		}
		r, err := journal(base, e.Name())
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return false, err
		}
		if !r.terminal() {
			return true, nil
		}
	}
	return false, nil
}

// BeginLocalUpdate holds the local CLI lease for the complete update, including
// no-restart installs. Remote admission records its durable intent under the
// same mutex; this bridges the gap before a separate worker can acquire locks.
func BeginLocalUpdate() (func(), error) {
	if os.Getuid() == 0 {
		p, err := update.ExecutablePath()
		if err != nil {
			return nil, err
		}
		return BeginProtectedLocalInstall(p)
	}
	acct, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil || !filepath.IsAbs(acct.HomeDir) {
		return noRelease, nil
	}
	// A caller may customize HOME, but it must still interlock with this
	// account's supervised daemon and its canonical installation journal.
	base, err := baseForHome(acct.HomeDir)
	if err != nil {
		if _, lookup := os.Lstat(filepath.Join(acct.HomeDir, ".pocketctl", "daemon-updates")); os.IsNotExist(lookup) {
			return noRelease, nil
		}
		return nil, err
	}
	return beginLocalAt(base)
}
func beginLocalAt(base string) (func(), error) {
	l, err := lock(base, "lock")
	if err != nil {
		return nil, err
	}
	defer l.Close()
	active, err := activeJournal(base)
	if err != nil {
		return nil, err
	}
	if active {
		return nil, errors.New("remote daemon update is active; inspect its result before starting a local update")
	}
	lease, err := localLease(base)
	if err != nil {
		return nil, errors.New("another local update is active or the install lock is unavailable")
	}
	return func() { lease.Close() }, nil
}

// A root-owned executable may also have local CLI callers from other accounts.
// Serialize the final rename with enrollment of its protected image pair.
func BeginProtectedLocalInstall(path string) (func(), error) {
	if !rootTarget(path) || os.Geteuid() != 0 {
		return noRelease, nil
	}
	if err := trustedRootPath(path); err != nil {
		return nil, err
	}
	base := brokerBase(path)
	if err := secureRootDir(base, 0711); err != nil {
		return nil, err
	}
	l, err := lock(base, "lock")
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		l.Close()
		return nil, err
	}
	for _, e := range entries {
		if !e.IsDir() || !validID(e.Name()) {
			continue
		}
		p, err := readPermit(filepath.Join(base, e.Name()))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || !p.done() {
			l.Close()
			return nil, errors.New("protected daemon update is active")
		}
	}
	return func() { l.Close() }, nil
}
