//go:build darwin || linux

package transaction

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/update"
)

const (
	policyDir  = "/etc/pocketctl/daemon-updates"
	sudoersDir = "/etc/sudoers.d"
)

func markerPath(uid int) string {
	return filepath.Join(policyDir, strconv.Itoa(uid))
}

// UpdatePolicy runs as the original account. Only the installed, protected
// executable may ask sudo to change the policy for that same account.
func UpdatePolicy(action string) error {
	if _, err := home(); err != nil {
		return errors.New(i18n.T("update_policy.user"))
	}
	exe, err := update.ExecutablePath()
	if err != nil {
		return err
	}
	elevated, err := eligible(exe)
	if err != nil {
		return fmt.Errorf("%s (%w)", i18n.T("update_policy.unsafe", exe), err)
	}
	uid := os.Getuid()
	if !elevated {
		fmt.Println(i18n.T("update_policy.direct", exe))
		return nil
	}
	switch action {
	case "enable", "disable":
		tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
		if err != nil {
			return errors.New(i18n.T("update_policy.tty"))
		}
		defer tty.Close()
		fmt.Fprintln(tty, i18n.T("update_policy."+action+"_notice", uid, exe))
		cmd := exec.Command("/usr/bin/sudo", "-k", "--", exe, "daemon", "update-transaction", "install-policy", action)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = tty, os.Stdout, os.Stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("%s (%w)", i18n.T("update_policy.failed"), err)
		}
	case "status":
	default:
		return errors.New(i18n.T("update_policy.usage"))
	}

	if _, err := os.Lstat(markerPath(uid)); os.IsNotExist(err) && action != "enable" {
		fmt.Println(i18n.T("update_policy.disabled", uid, exe))
		return nil
	}
	// Verify the effective policy without timestamp credentials. A valid file
	// alone cannot prove that sudo will run this command without a password.
	if action == "disable" || !delegated(uid, exe) || !probeDelegation(exe, nil) {
		return errors.New(i18n.T("update_policy.incomplete", uid, exe))
	}
	fmt.Println(i18n.T("update_policy.enabled", uid, exe))
	return nil
}

func probeDelegation(exe string, cred *syscall.Credential) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := enrollmentCommand(ctx, exe)
	// Test the non-interactive service case even when the CLI has a tty.
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Credential: cred}
	cmd.Stdin = strings.NewReader(policyProbe)
	return cmd.Run() == nil
}

// The privileged entry point accepts no UID, path, or sudoers text from the
// command line. Use the numeric sudoers identity even for unusual account names.
func installPolicy(action string) error {
	uid, err := strconv.ParseUint(os.Getenv("SUDO_UID"), 10, 32)
	gid, gidErr := strconv.ParseUint(os.Getenv("SUDO_GID"), 10, 32)
	if err != nil || gidErr != nil || uid == 0 || os.Geteuid() != 0 || (action != "enable" && action != "disable") {
		return errors.New(i18n.T("update_policy.user"))
	}
	os.Clearenv()
	if err := os.Setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"); err != nil {
		return err
	}
	exe, err := update.ExecutablePath()
	if err != nil || !rootTarget(exe) {
		return errors.New(i18n.T("update_policy.unsafe", exe))
	}
	if err := trustedRootPath(exe); err != nil {
		return err
	}
	info, err := os.Lstat(exe)
	if err != nil || !safeMode(info) {
		return errors.New(i18n.T("update_policy.unsafe", exe))
	}
	if err := imageAttributes(exe); err != nil {
		return err
	}
	// Never follow an administrator-created symlink inside /etc. The system
	// /etc itself may resolve to /private/etc on macOS.
	if err := trustedRootPath("/etc"); err != nil {
		return err
	}
	for _, dir := range []string{filepath.Dir(policyDir), policyDir} {
		if err := secureRootDir(dir, 0755); err != nil {
			return err
		}
	}
	fi, err := os.Lstat(sudoersDir)
	if err != nil || !fi.IsDir() || trustedRootPath(sudoersDir) != nil {
		return errors.New(i18n.T("update_policy.sudoers"))
	}
	l, err := lock(policyDir, "policy.lock")
	if err != nil {
		return err
	}
	defer l.Close()
	return configurePolicy(&syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}, exe, action == "enable")
}

func configurePolicy(caller *syscall.Credential, exe string, enable bool) error {
	uid := int(caller.Uid)
	marker := markerPath(uid)
	rule := filepath.Join(sudoersDir, "pocketctl-daemon-update-"+strconv.Itoa(uid))
	contents := fmt.Sprintf("# Managed by pocketctl daemon update-policy\n#%d ALL=(root) NOPASSWD: NOSETENV: %s daemon update-transaction install-enroll\n", uid, exe)
	hasRule, err := matchingFile(rule, contents)
	if err != nil {
		return err
	}
	hasMarker, err := matchingFile(marker, exe+"\n")
	if err != nil {
		return err
	}
	// A pre-existing marker without our managed rule may belong to an
	// administrator's manual setup. Do not adopt or revoke that policy.
	if hasMarker && !hasRule {
		return errors.New(i18n.T("update_policy.conflict", marker))
	}
	if !enable {
		// Revoke before removing the rule. Already enrolled recovery workers
		// own their permits independently and must remain able to roll back.
		if hasMarker {
			if err := removePolicyFile(marker); err != nil {
				return err
			}
		}
		if hasRule {
			if err := removePolicyFile(rule); err != nil {
				return err
			}
			_, err = run("/usr/sbin/visudo", "-c")
		}
		return err
	}
	if !hasRule {
		if err := createPolicyFile(rule, contents, 0440, true); err != nil {
			return err
		}
	}
	// visudo can succeed even when this system ignores /etc/sudoers.d.
	// Confirm inclusion before making the UID marker visible to workers.
	out, err := run("/usr/sbin/visudo", "-c")
	if err == nil && !includesRule(out, rule) {
		err = errors.New(i18n.T("update_policy.sudoers"))
	}
	if err == nil && !hasMarker {
		err = createPolicyFile(marker, exe+"\n", 0644, false)
		// A later sudoers entry may override the grant. Test as the original
		// user while we can still roll back only the files created here.
		if err == nil && !probeDelegation(exe, caller) {
			err = errors.Join(errors.New(i18n.T("update_policy.incomplete", uid, exe)), removePolicyFile(marker))
		}
	}
	if err != nil && !hasRule {
		return errors.Join(err, removePolicyFile(rule))
	}
	return err
}

func includesRule(report, rule string) bool {
	real, err := filepath.EvalSymlinks(rule)
	if err != nil {
		return false
	}
	for _, line := range strings.Split(report, "\n") {
		name, _, ok := strings.Cut(line, ":")
		if ok && (name == rule || name == real) {
			return true
		}
	}
	return false
}

func matchingFile(path, want string) (bool, error) {
	fi, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if fi.Mode().IsRegular() && fi.Size() == int64(len(want)) && fi.Sys().(*syscall.Stat_t).Nlink == 1 && trustedRootPath(path) == nil {
		if data, err := os.ReadFile(path); err == nil && string(data) == want {
			return true, nil
		}
	}
	return false, errors.New(i18n.T("update_policy.conflict", path))
}

func removePolicyFile(path string) error {
	if err := os.Remove(path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// Stage under a dotted name (ignored by sudoers includedir). Hard-linking
// publishes without replacing an existing file, even if another writer races.
func createPolicyFile(path, data string, mode os.FileMode, validate bool) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".pocketctl-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if _, err := f.WriteString(data); err != nil {
		return err
	}
	if err := f.Chmod(mode); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := trustedRootPath(f.Name()); err != nil {
		return err
	}
	if validate {
		if _, err := run("/usr/sbin/visudo", "-cf", f.Name()); err != nil {
			return err
		}
	}
	if err := os.Link(f.Name(), path); err != nil {
		return err
	}
	if err := syncDir(dir); err != nil {
		return errors.Join(err, removePolicyFile(path))
	}
	return nil
}
