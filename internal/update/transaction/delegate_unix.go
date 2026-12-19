//go:build darwin || linux

package transaction

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/update"
)

const policyProbe = "check-policy\n"

func delegated(uid int, exe string) bool {
	if uid <= 0 || !rootTarget(exe) {
		return false
	}
	for _, dir := range []string{filepath.Dir(policyDir), policyDir} {
		fi, err := os.Lstat(dir)
		if err != nil || !fi.IsDir() || trustedRootPath(dir) != nil {
			return false
		}
	}
	path := markerPath(uid)
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > 512 || trustedRootPath(path) != nil {
		return false
	}
	data, err := os.ReadFile(path)
	return err == nil && string(data) == exe+"\n"
}

func enrollmentHeader(in *bufio.Reader) (id, tag, old string, err error) {
	line, e := in.ReadSlice('\n')
	if e != nil || len(line) > 220 {
		return "", "", "", errors.New("invalid enrollment header")
	}
	parts := strings.Split(string(line[:len(line)-1]), " ")
	if len(parts) != 3 || !validID(parts[0]) || !validTag(parts[1]) || !validHash(parts[2]) {
		return "", "", "", errors.New("invalid enrollment intent")
	}
	return parts[0], parts[1], parts[2], nil
}

func delegatedEnroll(installedVersion string) error {
	uid, err := strconv.Atoi(os.Getenv("SUDO_UID"))
	if err != nil || uid <= 0 || os.Geteuid() != 0 {
		return errors.New("delegated enrollment requires a sudo identity")
	}
	exe, err := update.ExecutablePath()
	if err != nil || !delegated(uid, exe) {
		return errors.New("administrator delegation is not enabled for this user and executable")
	}
	in := bufio.NewReaderSize(os.Stdin, 512)
	// This read-only check uses the same command and authorization as a real
	// enrollment but never opens a transaction or writes a permit.
	if prefix, err := in.Peek(len(policyProbe)); err == nil && string(prefix) == policyProbe {
		_, _ = in.Discard(len(policyProbe))
		if _, err := in.ReadByte(); err != io.EOF {
			return errors.New("invalid policy check")
		}
		return nil
	}
	id, tag, old, err := enrollmentHeader(in)
	if err != nil {
		return err
	}
	return rootEnroll(id, tag, old, installedVersion, in)
}

func enrollmentCommand(ctx context.Context, exe string) *exec.Cmd {
	// Ignore cached credentials and never prompt, even on an interactive tty.
	return exec.CommandContext(ctx, "/usr/bin/sudo", "-n", "-k", "--", exe, "daemon", "update-transaction", "install-enroll")
}

func tryDelegated(base string, r *record) error {
	if !delegated(r.UID, r.Executable) {
		return errors.New("not delegated")
	}
	in, err := os.Open(filepath.Join(r.dir(base), "candidate"))
	if err != nil {
		return err
	}
	defer in.Close()
	cmd := enrollmentCommand(context.Background(), r.Executable)
	header := fmt.Sprintf("%s %s %s\n", r.ID, r.Target, r.OldSHA)
	cmd.Stdin = io.MultiReader(strings.NewReader(header), in)
	return cmd.Run()
}

// Keep the supervisor's polling loop cheap when no policy exists. A newly
// published UID record takes effect on the next tick. If only sudoers changed,
// back off failed enrollments instead of invoking sudo every second.
type policyWatch struct {
	path   string
	marker os.FileInfo
	next   time.Time
}

func (w *policyWatch) due(now time.Time) bool {
	marker, _ := os.Lstat(w.path)
	if marker == nil || !marker.Mode().IsRegular() {
		w.marker = nil
		return false
	}
	if w.marker != nil && os.SameFile(marker, w.marker) && marker.ModTime().Equal(w.marker.ModTime()) && now.Before(w.next) {
		return false
	}
	w.marker, w.next = marker, now.Add(5*time.Minute)
	return true
}

func (r *record) retryAuthorization(now time.Time, watch *policyWatch) bool {
	if r.Phase != "awaiting_authorization" || !r.Elevated || !now.Before(r.Deadline) {
		return false
	}
	if !watch.due(now) {
		return false
	}
	// An interactive authorization may already have enrolled a permit.
	// Let the normal permit state machine handle it, including invalid files.
	_, err := readPermit(brokerDir(r.Executable, r.ID))
	return os.IsNotExist(err)
}
