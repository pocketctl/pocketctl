//go:build darwin || linux

package transaction

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/update"
)

// Only the installed root-controlled pocketctl can enroll a protected pair.
// The recovery executable always runs from a root-controlled copy of the old
// image. The user's only writable object is a one-byte action mailbox inside
// that directory. It cannot contain a pathname, executable, URL or digest.
func rootTarget(p string) bool {
	return p == "/usr/local/bin/pocketctl" || p == "/usr/bin/pocketctl" || p == "/opt/homebrew/bin/pocketctl"
}
func brokerBase(p string) string    { return filepath.Join(filepath.Dir(p), ".pocketctl-update") }
func brokerDir(p, id string) string { return filepath.Join(brokerBase(p), id) }

var errProtectedConflict = errors.New("protected transaction conflict")

type permit struct {
	ID, Tag, Old, New, State string
	UID                      int
	Deadline                 time.Time
	Mode                     os.FileMode
	GID                      uint32
}

func (p *permit) save(dir string) error { return save(filepath.Join(dir, "permit.json"), p, 0644) }
func readPermit(dir string) (permit, error) {
	var p permit
	err := load(filepath.Join(dir, "permit.json"), &p)
	return p, err
}
func rootEnroll(id, tag, old, installedVersion string, in io.Reader) error {
	if os.Geteuid() != 0 || !validID(id) || !validTag(tag) || !validHash(old) || !update.IsNewerVersion(installedVersion, tag) {
		return errors.New("invalid privileged transaction")
	}
	uid, err := strconv.Atoi(os.Getenv("SUDO_UID"))
	if err != nil || uid <= 0 {
		return errors.New("original sudo user required")
	}
	// A delegated user must not choose a proxy or alternate TLS trust store
	// for the privileged official-checksum lookup.
	os.Clearenv()
	if err := os.Setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"); err != nil {
		return err
	}
	target, err := update.ExecutablePath()
	if err != nil || !rootTarget(target) {
		return errors.New("unsupported privileged installation path")
	}
	if err = imageAttributes(target); err != nil {
		return err
	}
	if err = trustedRootPath(target); err != nil {
		return err
	}
	info, err := os.Lstat(target)
	if err != nil || !safeMode(info) {
		return errors.New("unsafe privileged executable")
	}
	base := brokerBase(target)
	if err = secureRootDir(base, 0711); err != nil {
		return err
	}
	l, err := lock(base, "lock")
	if err != nil {
		return err
	}
	defer l.Close()
	dir := brokerDir(target, id)
	entries, err := os.ReadDir(base)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !validID(e.Name()) || !e.IsDir() || e.Name() == id {
			continue
		}
		existing, err := readPermit(filepath.Join(base, e.Name()))
		if os.IsNotExist(err) {
			continue
		}
		if err == nil && existing.State == "enrolled" && time.Now().After(existing.Deadline) {
			existing.State = "expired"
			if err = existing.save(filepath.Join(base, e.Name())); err != nil {
				return err
			}
		}
		if err != nil || !existing.done() {
			return errors.New("another protected transaction requires recovery")
		}
	}
	if err = secureRootDir(dir, 0711); err != nil {
		return err
	}
	p, err := readPermit(dir)
	if err == nil {
		if p.ID != id || p.Tag != tag || p.Old != old || p.UID != uid || (p.State != "armed" && p.State != "enrolled") {
			return errors.New("privileged transaction intent changed or already used")
		}
	} else {
		if !os.IsNotExist(err) {
			return err
		}
		sum, err := digest(target)
		if err != nil || sum != old {
			return errors.New("installed image no longer matches original")
		}
		// Resolve the official checksum in the privileged process. Never
		// accept a file path, mirror URL or candidate digest from the user.
		bin, err := update.ResolveBinary(tag)
		if err != nil {
			return err
		}
		limit := bin.Size
		if limit <= 0 || limit > 1<<30 {
			limit = 1 << 30
		}
		if err := copyReader(io.LimitReader(in, limit+1), filepath.Join(dir, "candidate"), bin.SHA, 0600, nil); err != nil {
			return err
		}
		if err := copyImage(target, filepath.Join(dir, "previous"), old, 0700, nil); err != nil {
			return err
		}
		if err := publish(filepath.Join(dir, "request"), 0600, nil, func(f *os.File) error { _, err := f.Write([]byte{'-'}); return err }); err != nil {
			return err
		}
		if err := os.Chown(filepath.Join(dir, "request"), uid, -1); err != nil {
			return err
		}
		p = permit{ID: id, Tag: tag, Old: old, New: bin.SHA, UID: uid, State: "enrolled", Deadline: time.Now().Add(15 * time.Minute), Mode: info.Mode().Perm(), GID: info.Sys().(*syscall.Stat_t).Gid}
		if err := p.save(dir); err != nil {
			return err
		}
	}
	j, err := worker(id, filepath.Join(dir, "previous"), true)
	if err != nil {
		return err
	}
	if err = j.install(); err != nil {
		// Registration did not complete; no mutation can begin in this state.
		// A worker concurrently submitted to the manager observes this under
		// the registration lock before considering an apply request.
		if pending, e := readPermit(dir); e == nil && pending.State == "enrolled" {
			pending.State = "expired"
			if e = pending.save(dir); e != nil {
				return e
			}
		}
		return err
	}
	return nil
}
func (p *permit) done() bool {
	return p.State == "committed" || p.State == "restored" || p.State == "expired"
}
func (p *permit) replace(target, dir, desired string) error {
	if err := imageAttributes(target); err != nil {
		return err
	}
	if err := trustedRootPath(target); err != nil {
		return err
	}
	info, err := os.Lstat(target)
	if err != nil {
		return err
	}
	st := info.Sys().(*syscall.Stat_t)
	if !safeMode(info) || st.Uid != 0 || st.Gid != p.GID || info.Mode().Perm() != p.Mode {
		return fmt.Errorf("%w: target attributes changed", errProtectedConflict)
	}
	sha, err := digest(target)
	if err != nil {
		return err
	}
	if sha != p.Old && sha != p.New {
		return fmt.Errorf("%w: installed binary changed outside this task", errProtectedConflict)
	}
	if sha == desired {
		return nil
	}
	src := "candidate"
	if desired == p.Old {
		src = "previous"
	}
	return copyImage(filepath.Join(dir, src), target, desired, p.Mode, st)
}
func brokerStep(target, dir string, p *permit, cmd byte, now time.Time) error {
	return brokerStepWith(dir, p, cmd, now, func(sha string) error { return p.replace(target, dir, sha) })
}
func brokerStepWith(dir string, p *permit, cmd byte, now time.Time, replace func(string) error) error {
	switch p.State {
	case "enrolled":
		p.State = "armed"
		return p.save(dir)
	case "armed":
		if cmd == 'r' || now.After(p.Deadline) {
			p.State = "expired"
			return p.save(dir)
		}
		if cmd != 'a' {
			return nil
		}
		p.State = "applying"
		p.Deadline = now.Add(6 * time.Minute)
		if err := p.save(dir); err != nil {
			return err
		}
		fallthrough
	case "applying":
		if now.After(p.Deadline) || cmd == 'r' {
			p.State = "restoring"
			return p.save(dir)
		}
		if err := replace(p.New); err != nil {
			return err
		}
		p.State = "applied"
		return p.save(dir)
	case "applied":
		if now.After(p.Deadline) || cmd == 'r' {
			p.State = "restoring"
			return p.save(dir)
		}
		if cmd == 'c' {
			p.State = "committed"
			return p.save(dir)
		}
	case "restoring":
		if err := replace(p.Old); err != nil {
			return err
		}
		p.State = "restored"
		return p.save(dir)
	}
	return nil
}
func rootSupervise(id string) error {
	if os.Geteuid() != 0 || !validID(id) {
		return errors.New("invalid root supervisor")
	}
	exe, err := update.ExecutablePath()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	target := filepath.Join(filepath.Dir(filepath.Dir(dir)), "pocketctl")
	if !rootTarget(target) || exe != filepath.Join(brokerDir(target, id), "previous") {
		return errors.New("unrecognized recovery executable")
	}
	if err := trustedRootPath(exe); err != nil {
		return err
	}
	registration, err := lock(filepath.Dir(dir), "lock")
	if err != nil {
		return err
	}
	registration.Close()
	l, err := lock(dir, "worker.lock")
	if err != nil {
		return err
	}
	defer l.Close()
	for {
		p, err := readPermit(dir)
		if err != nil {
			return err
		}
		if p.ID != id || !validHash(p.Old) || !validHash(p.New) {
			return errors.New("invalid protected journal")
		}
		if p.done() {
			j, err := worker(id, exe, true)
			if err != nil {
				return err
			}
			if err = j.retire(); err != nil {
				return err
			}
			_ = os.Remove(filepath.Join(dir, "candidate"))
			_ = os.Remove(exe)
			_ = os.Remove(filepath.Join(dir, "request"))
			return j.leave()
		}
		// The file may have arbitrary size; consume only its first byte.
		var b [1]byte
		f, err := os.Open(filepath.Join(dir, "request"))
		if err != nil {
			return err
		}
		_, _ = f.ReadAt(b[:], 0)
		f.Close()
		if err := brokerStep(target, dir, &p, b[0], time.Now()); err != nil {
			// A changed third-party executable is never overwritten. Stop
			// automatic attempts and expose the administrative conflict.
			if errors.Is(err, errProtectedConflict) || errors.Is(err, errImageDigestChanged) {
				p.State = "needs_attention"
				return p.save(dir)
			}
			// The durable intent survives transient read, write and sync errors.
			// The native supervisor retries from the last persisted state.
			return err
		}
		if p.State == "needs_attention" {
			return nil
		}
		time.Sleep(time.Second)
	}
}
func (r *record) protected(action byte) error {
	dir := brokerDir(r.Executable, r.ID)
	deadline := time.Now().Add(20 * time.Second)
	for {
		p, err := readPermit(dir)
		if err != nil {
			return err
		}
		if p.ID != r.ID || p.TargetMismatch(r) {
			return fmt.Errorf("%w: intent mismatch", errProtectedConflict)
		}
		if (action == 'a' && p.State == "applied") || (action == 'c' && p.State == "committed") || (action == 'r' && (p.State == "restored" || p.State == "expired")) {
			return nil
		}
		if p.done() || p.State == "needs_attention" {
			return fmt.Errorf("%w: permit is %s", errProtectedConflict, p.State)
		}
		if time.Now().After(deadline) {
			return errors.New("protected supervisor did not acknowledge action")
		}
		f, err := os.OpenFile(filepath.Join(dir, "request"), os.O_WRONLY, 0)
		if err != nil {
			return err
		}
		_, err = f.WriteAt([]byte{action}, 0)
		if err == nil {
			err = f.Sync()
		}
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return err
		}
		time.Sleep(300 * time.Millisecond)
	}
}
func (p *permit) TargetMismatch(r *record) bool {
	return p.Tag != r.Target || p.UID != r.UID || p.Old != r.OldSHA || !strings.EqualFold(p.New, r.NewSHA)
}
