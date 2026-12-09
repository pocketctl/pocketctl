//go:build darwin || linux

package transaction

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/service"
)

func run(tool string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, tool, args...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%s: %w: %.300s", filepath.Base(tool), err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}
func esc(s string) string { var b bytes.Buffer; _ = xml.EscapeText(&b, []byte(s)); return b.String() }
func unitArg(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%", "$", "$$").Replace(s) + `"`
}

type workerJob struct {
	key, path, domain, helper, id string
	system                        bool
}

func worker(id, helper string, system bool) (workerJob, error) {
	if !validID(id) || !filepath.IsAbs(helper) || strings.ContainsAny(helper, "\r\n\x00") {
		return workerJob{}, errors.New("invalid worker identity")
	}
	var h string
	if !system {
		var err error
		h, err = os.UserHomeDir()
		if err != nil {
			return workerJob{}, err
		}
	}
	job := workerJob{key: "me.pocketctl.update." + id, helper: helper, id: id, system: system}
	if system {
		job.key += ".install"
	}
	if runtime.GOOS == "darwin" {
		dir := filepath.Join(h, "Library", "LaunchAgents")
		job.domain = fmt.Sprintf("gui/%d", os.Getuid())
		if system {
			dir = "/Library/LaunchDaemons"
			job.domain = "system"
		}
		job.path = filepath.Join(dir, job.key+".plist")
	} else {
		dir := filepath.Join(h, ".config", "systemd", "user")
		if system {
			dir = "/etc/systemd/system"
		}
		job.path = filepath.Join(dir, job.key+".service")
	}
	return job, nil
}
func (j workerJob) args() []string {
	action := "supervise"
	if j.system {
		action = "install-supervise"
	}
	return []string{j.helper, "daemon", "update-transaction", action, j.id}
}
func (j workerJob) definition() string {
	if runtime.GOOS == "darwin" {
		var args strings.Builder
		for _, arg := range j.args() {
			args.WriteString("<string>" + esc(arg) + "</string>")
		}
		return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>` + j.key + `</string><key>ProgramArguments</key><array>` + args.String() + `</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>3</integer></dict></plist>`
	}
	args := j.args()
	for i := range args {
		args[i] = unitArg(args[i])
	}
	target := "default.target"
	if j.system {
		target = "multi-user.target"
	}
	return "[Unit]\nDescription=PocketCtl update recovery\n[Service]\nType=simple\nExecStart=" + strings.Join(args, " ") + "\nRestart=on-failure\nRestartSec=3\n[Install]\nWantedBy=" + target + "\n"
}
func (j workerJob) systemctl(args ...string) (string, error) {
	if !j.system {
		args = append([]string{"--user"}, args...)
	}
	return run("/usr/bin/systemctl", args...)
}
func (j workerJob) install() error {
	dir := filepath.Dir(j.path)
	if j.system {
		if err := trustedRootPath(dir); err != nil {
			return err
		}
	} else if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	def := j.definition()
	// The task UUID names a private new job. An interrupted write can be
	// retried, but an unrelated administrator's job must never be replaced.
	data, err := os.ReadFile(j.path)
	if os.IsNotExist(err) {
		if err = publish(j.path, 0644, nil, func(f *os.File) error { _, e := f.WriteString(def); return e }); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if j.system && trustedRootPath(j.path) != nil {
		return errors.New("untrusted recovery unit")
	} else if string(data) != def {
		return errors.New("worker definition differs")
	}
	if runtime.GOOS == "darwin" {
		if _, err := run("/bin/launchctl", "print", j.domain+"/"+j.key); err == nil {
			_, err = run("/bin/launchctl", "kickstart", j.domain+"/"+j.key)
			return err
		}
		_, err = run("/bin/launchctl", "bootstrap", j.domain, j.path)
		return err
	}
	if _, err = j.systemctl("daemon-reload"); err != nil {
		return err
	}
	_, err = j.systemctl("enable", "--now", j.key+".service")
	return err
}
func (j workerJob) retire() error {
	if runtime.GOOS != "darwin" {
		if _, err := j.systemctl("disable", j.key+".service"); err != nil {
			return err
		}
	}
	if err := os.Remove(j.path); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := syncDir(filepath.Dir(j.path)); err != nil {
		return err
	}
	if runtime.GOOS != "darwin" {
		_, err := j.systemctl("daemon-reload")
		return err
	}
	// A successful exit satisfies KeepAlive.SuccessfulExit=false. Removing
	// the plist prevents later login/boot from loading this completed job.
	return nil
}

// Retire has already removed persistent registration and the caller has
// finished artifact cleanup. Bootout may terminate this process immediately.
func (j workerJob) leave() error {
	if runtime.GOOS == "darwin" {
		_, err := run("/bin/launchctl", "bootout", j.domain+"/"+j.key)
		return err
	}
	return nil
}
func restartDaemon() error {
	if runtime.GOOS == "darwin" {
		_, err := run("/bin/launchctl", "kickstart", "-k", fmt.Sprintf("gui/%d/%s", os.Getuid(), service.Label))
		return err
	}
	_, err := run("/usr/bin/systemctl", "--user", "restart", "pocketctl.service")
	return err
}

// Check the effective loaded definition as well as the definition on disk.
// We leave both the service and its original launch flags completely intact.
func checkDefinition(info service.Info, path string) error {
	if !info.Installed || !info.Loaded {
		return errors.New("daemon service is not installed and loaded")
	}
	if runtime.GOOS == "darwin" {
		if info.ProgramPath != path {
			return errors.New("launchd program differs from running executable")
		}
		program, err := run("/usr/bin/plutil", "-extract", "ProgramArguments.0", "raw", "-o", "-", info.UnitPath)
		if err != nil || program != path {
			return errors.New("launch agent program arguments differ from running executable")
		}
		if p, e := run("/usr/bin/plutil", "-extract", "Program", "raw", "-o", "-", info.UnitPath); e == nil && p != path {
			return errors.New("launch agent has another program")
		}
		return nil
	}
	out, err := run("/usr/bin/systemctl", "--user", "show", "pocketctl.service", "--property=FragmentPath,DropInPaths,ExecStart,NeedDaemonReload")
	if err != nil {
		return err
	}
	values := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok {
			values[k] = v
		}
	}
	if values["FragmentPath"] != info.UnitPath || values["DropInPaths"] != "" || values["NeedDaemonReload"] != "no" || !strings.HasPrefix(values["ExecStart"], "{ path="+path+" ;") {
		return errors.New("unsupported or changed systemd service definition")
	}
	return nil
}
func matchesImage(pid int, path string) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	if runtime.GOOS == "linux" {
		live, err := os.Stat(fmt.Sprintf("/proc/%d/exe", pid))
		return err == nil && os.SameFile(live, info)
	}
	// A pathname alone may point at a replacement inode while launchd
	// continues to run the prior executable. lsof exposes the mapped vnode.
	out, err := run("/usr/sbin/lsof", "-nP", "-a", "-p", strconv.Itoa(pid), "-d", "txt", "-F", "fDin")
	return err == nil && mappedVnode(out, path, info)
}
