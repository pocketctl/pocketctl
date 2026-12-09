//go:build darwin || linux

package transaction

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/pocketctl/pocketctl/internal/update"
)

func delegated(uid int, exe string) bool {
	if uid <= 0 || !rootTarget(exe) {
		return false
	}
	for _, dir := range []string{"/etc/pocketctl", "/etc/pocketctl/daemon-updates"} {
		fi, err := os.Lstat(dir)
		if err != nil || !fi.IsDir() || trustedRootPath(dir) != nil {
			return false
		}
	}
	path := filepath.Join("/etc/pocketctl/daemon-updates", strconv.Itoa(uid))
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
	id, tag, old, err := enrollmentHeader(in)
	if err != nil {
		return err
	}
	return rootEnroll(id, tag, old, installedVersion, in)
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
	// -k with a command ignores cached sudo credentials; -n forbids a prompt.
	// This exact command must be authorized by the local administrator.
	cmd := exec.Command("/usr/bin/sudo", "-n", "-k", "--", r.Executable, "daemon", "update-transaction", "install-enroll")
	header := fmt.Sprintf("%s %s %s\n", r.ID, r.Target, r.OldSHA)
	cmd.Stdin = io.MultiReader(strings.NewReader(header), in)
	return cmd.Run()
}
