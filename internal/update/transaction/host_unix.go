//go:build darwin || linux

package transaction

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/service"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/update"
)

type record struct {
	// The source service answers a read-only probe before the short cutover
	// fence. A fresh challenge disambiguates retries within the same task.
	Challenge                                                               string
	HandoffSupported                                                        bool
	Plan                                                                    session.UpdatePlan
	WaitUntil                                                               time.Time
	Account, Relay                                                          string
	UnitUID, UnitGID                                                        uint32
	UnitMode                                                                os.FileMode
	RollbackStarts                                                          int
	RetryRestartAfter                                                       time.Time
	ID, Source, Target, Phase, Detail                                       string
	Executable, OldSHA, NewSHA, Unit, UnitSHA, InitialToken, DaemonID, Home string
	UID, GID                                                                int
	BinaryUID, BinaryGID                                                    uint32
	Mode                                                                    os.FileMode
	Policy                                                                  config.DaemonSecurityPolicy
	Elevated, Worker, Confirmed                                             bool
	Deadline                                                                time.Time
}

func (r *record) terminal() bool {
	switch r.Phase {
	case "succeeded", "rolled_back", "failed":
		return true
	}
	return false
}
func (r *record) dir(base string) string { return filepath.Join(base, r.ID) }
func (r *record) store(base string) error {
	return save(filepath.Join(r.dir(base), "journal.json"), r, 0600)
}
func (r *record) transition(base, phase, detail string) error {
	r.Phase, r.Detail = phase, detail
	return r.store(base)
}
func journal(base, id string) (record, error) {
	var r record
	err := load(filepath.Join(base, id, "journal.json"), &r)
	if err == nil && (r.ID != id || !validTag(r.Target) || r.Home != filepath.Dir(filepath.Dir(base)) || r.UID != os.Getuid()) {
		err = errors.New("invalid local transaction journal")
	}
	return r, err
}
func home() (string, error) {
	if os.Geteuid() == 0 || os.Geteuid() != os.Getuid() {
		return "", errors.New("run as the daemon's original user")
	}
	u, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil {
		return "", err
	}
	h, err := os.UserHomeDir()
	if err != nil || h != u.HomeDir || !filepath.IsAbs(h) {
		return "", errors.New("original user HOME required")
	}
	return h, nil
}
func baseDir() (string, error) {
	h, err := home()
	if err != nil {
		return "", err
	}
	return baseForHome(h)
}
func baseForHome(h string) (string, error) {
	dir := filepath.Join(h, ".pocketctl")
	if err := secureDir(dir, 0700, os.Getuid()); err != nil {
		return "", err
	}
	base := filepath.Join(dir, "daemon-updates")
	return base, secureDir(base, 0700, os.Getuid())
}
func Supported() bool {
	if _, err := home(); err != nil {
		return false
	}
	tool := "/usr/bin/systemd-run"
	if runtime.GOOS == "darwin" {
		tool = "/usr/bin/sandbox-exec"
	}
	if _, err := os.Stat(tool); err != nil {
		return false
	}
	s, err := service.Status()
	if err != nil || !s.Running || s.PID != os.Getpid() {
		return false
	}
	path, err := update.ExecutablePath()
	if err != nil || checkDefinition(s, path) != nil {
		return false
	}
	_, err = eligible(path)
	return err == nil
}
func running(path string) (*daemon.DaemonState, service.Info, error) {
	state, err := daemon.ReadState()
	if err != nil {
		return nil, service.Info{}, err
	}
	s, err := service.Status()
	if err != nil {
		return nil, s, err
	}
	if !s.Running || s.PID != state.PID || state.DaemonID == "" || !sameUser(s.PID) || !matchesImage(s.PID, path) {
		return nil, s, errors.New("supervisor and executable identity do not match")
	}
	ok, err := daemon.VerifyRuntimeIdentity(s.PID, state.RuntimeInstanceToken)
	if err != nil || !ok {
		return nil, s, errors.New("daemon runtime identity changed")
	}
	if err := checkDefinition(s, path); err != nil {
		return nil, s, err
	}
	return state, s, nil
}
func policy() (config.DaemonSecurityPolicy, error) {
	p, err := config.LoadDaemonSecurityPolicy()
	if err != nil {
		return p, err
	}
	valid, err := session.NewCwdPolicy(p.AllowedCwdRoots)
	if err != nil || !slices.Equal(valid.Roots(), p.AllowedCwdRoots) {
		return p, errors.New("host security policy is not canonical")
	}
	return p, nil
}
func snapshot(r *record, source string) error {
	path, err := update.ExecutablePath()
	if err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil || !safeMode(info) {
		return errors.New("unsafe installed executable")
	}
	state, s, err := running(path)
	if err != nil {
		return err
	}
	if state.PID != os.Getpid() || !sameVersion(source, state.Version) || !update.IsNewerVersion(state.Version, r.Target) {
		return errors.New("source or target version mismatch")
	}
	r.Account, r.Relay = state.AccountID, state.RelayURL
	if r.Policy, err = policy(); err != nil {
		return err
	}
	if r.OldSHA, err = digest(path); err != nil {
		return err
	}
	if r.UnitSHA, err = digest(s.UnitPath); err != nil {
		return err
	}
	r.Unit, r.InitialToken, r.DaemonID = s.UnitPath, state.RuntimeInstanceToken, state.DaemonID
	r.Executable, r.Mode = path, info.Mode().Perm()
	st := info.Sys().(*syscall.Stat_t)
	r.BinaryUID, r.BinaryGID = st.Uid, st.Gid
	fi, err := definitionInfo(r.Unit)
	if err != nil {
		return err
	}
	unitStat := fi.Sys().(*syscall.Stat_t)
	r.UnitUID, r.UnitGID, r.UnitMode = unitStat.Uid, unitStat.Gid, fi.Mode().Perm()
	r.Elevated, err = eligible(path)
	return err
}
func eligible(path string) (bool, error) {
	info, err := os.Lstat(path)
	if err != nil || !safeMode(info) {
		return false, errors.New("unsafe installation target")
	}
	if err := imageAttributes(path); err != nil {
		return false, err
	}
	elevated, err := update.NeedsElevation(path)
	if err != nil {
		return false, err
	}
	if elevated {
		if !rootTarget(path) {
			return false, errors.New("unsupported privileged installation path")
		}
		if err := trustedRootPath(path); err != nil {
			return false, err
		}
	}
	if !elevated {
		for dir := filepath.Dir(path); ; dir = filepath.Dir(dir) {
			fi, err := os.Lstat(dir)
			if err != nil {
				return false, err
			}
			uid := int(fi.Sys().(*syscall.Stat_t).Uid)
			if !fi.IsDir() || (uid != os.Getuid() && uid != 0) || fi.Mode().Perm()&0022 != 0 {
				return false, errors.New("unsafe executable installation directory")
			}
			if err := checkDirectDirectoryACL(dir); err != nil {
				return false, err
			}
			if dir == filepath.Dir(dir) {
				break
			}
		}
	}
	return elevated, nil
}
func definitionInfo(path string) (os.FileInfo, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm()&0022 != 0 {
		return nil, errors.New("unsafe daemon service definition")
	}
	owner := int(fi.Sys().(*syscall.Stat_t).Uid)
	if owner != os.Getuid() && owner != 0 {
		return nil, errors.New("unexpected daemon service owner")
	}
	return fi, nil
}
func (r *record) covers(sessions []daemon.SessionState) bool {
	for _, s := range sessions {
		switch s.Status {
		case protocol.StatusExited, protocol.StatusCompleted, protocol.StatusError, protocol.StatusKilled, protocol.StatusDisconnected:
		default:
			if s.Source == "observer" || s.Source == "terminal" && s.ControlMode != protocol.ControlManaged {
				continue
			}
			owner, ok := r.Plan.Required[s.SessionID]
			if !ok || owner.Agent != s.Agent {
				return false
			}
		}
	}
	return true
}
func sameVersion(a, b string) bool { return strings.TrimPrefix(a, "v") == strings.TrimPrefix(b, "v") }
func Request(id, source, target string, busy bool) (string, string) {
	if !validID(id) || !validTag(target) {
		return "failed", "invalid_update_intent"
	}
	base, err := baseDir()
	if err != nil {
		return "retry_later", "journal_unavailable"
	}
	return requestAt(base, id, source, target, busy)
}
func requestAt(base, id, source, target string, busy bool) (string, string) {
	l, err := lock(base, "lock")
	if err != nil {
		return "retry_later", "journal_unavailable"
	}
	defer l.Close()
	r, err := journal(base, id)
	if err == nil {
		if r.Target != target || !sameVersion(r.Source, source) {
			return "failed", "task_intent_changed"
		}
		if !r.Worker && r.Phase == "queued" {
			return startWorker(base, &r)
		}
		return r.Phase, r.Detail
	}
	if !os.IsNotExist(err) {
		return "retry_later", "journal_unreadable"
	}
	conflict, err := activeJournal(base)
	if err != nil {
		return "retry_later", "journal_unreadable"
	}
	lease, lockErr := localLease(base)
	if lockErr == nil {
		defer lease.Close()
	} else if !errors.Is(lockErr, syscall.EWOULDBLOCK) {
		return "retry_later", "journal_unavailable"
	}
	h := filepath.Dir(filepath.Dir(base))
	r = record{ID: id, Source: source, Target: target, Home: h, UID: os.Getuid(), GID: os.Getgid(), Phase: "queued", Deadline: time.Now().Add(24 * time.Hour)}
	if err = secureDir(r.dir(base), 0700, r.UID); err != nil {
		return "retry_later", "journal_unavailable"
	}
	if lockErr != nil {
		r.Phase, r.Detail = "failed", "local_update_active"
	} else if conflict {
		r.Phase, r.Detail = "failed", "another_update_active"
	} else if err = snapshot(&r, source); err != nil {
		r.Phase, r.Detail = "failed", "host_preflight_failed"
		fmt.Fprintln(os.Stderr, "update preflight:", err)
	}
	if busy && r.Phase == "queued" {
		r.Detail = "waiting_for_sessions"
	}
	if err = r.store(base); err != nil {
		return "retry_later", "journal_unavailable"
	}
	if r.Phase != "queued" {
		return r.Phase, r.Detail
	}
	return startWorker(base, &r)
}
func startWorker(base string, r *record) (string, string) {
	old := filepath.Join(r.dir(base), "previous")
	err := copyImage(r.Executable, old, r.OldSHA, 0700, nil)
	if err == nil {
		err = copyImage(r.Unit, filepath.Join(r.dir(base), "service.definition"), r.UnitSHA, 0600, nil)
	}
	if err == nil {
		var j workerJob
		j, err = worker(r.ID, old, false)
		if err == nil {
			err = j.install()
		}
	}
	if err != nil {
		if err := r.transition(base, "failed", "recovery_service_unavailable"); err != nil {
			return "retry_later", "journal_unavailable"
		}
		return r.Phase, r.Detail
	}
	r.Worker = true
	if err := r.store(base); err != nil {
		return "retry_later", "journal_unavailable"
	}
	return r.Phase, r.Detail
}
func (r *record) verifySettings() error {
	h, err := home()
	if err != nil || h != r.Home || os.Getuid() != r.UID || os.Getgid() != r.GID {
		return errors.New("daemon user changed")
	}
	info, err := os.Lstat(r.Executable)
	if err != nil || !safeMode(info) || info.Mode().Perm() != r.Mode {
		return errors.New("installed executable mode changed")
	}
	st := info.Sys().(*syscall.Stat_t)
	if st.Uid != r.BinaryUID || st.Gid != r.BinaryGID {
		return errors.New("installed executable owner changed")
	}
	p, err := policy()
	if err != nil || !slices.Equal(p.AllowedCwdRoots, r.Policy.AllowedCwdRoots) || p.TrustedActionPolicy != r.Policy.TrustedActionPolicy || p.AllowDangerousRemotePermissions != r.Policy.AllowDangerousRemotePermissions {
		return errors.New("daemon security policy changed")
	}
	s, err := service.Status()
	if err != nil {
		return err
	}
	if s.UnitPath != r.Unit {
		return errors.New("daemon service changed")
	}
	fi, err := definitionInfo(r.Unit)
	if err != nil {
		return err
	}
	unitStat := fi.Sys().(*syscall.Stat_t)
	if unitStat.Uid != r.UnitUID || unitStat.Gid != r.UnitGID || fi.Mode().Perm() != r.UnitMode {
		return errors.New("daemon service ownership or permissions changed")
	}
	sum, err := digest(r.Unit)
	if err != nil || sum != r.UnitSHA {
		return errors.New("daemon definition changed")
	}
	return checkDefinition(s, r.Executable)
}
func (r *record) healthy(tag, sha string, original bool) (*daemon.DaemonState, error) {
	if err := r.verifySettings(); err != nil {
		return nil, err
	}
	state, _, err := running(r.Executable)
	if err != nil {
		return nil, err
	}
	if state.DaemonID != r.DaemonID || !sameVersion(state.Version, tag) || (r.InitialToken == state.RuntimeInstanceToken) != original {
		return nil, errors.New("unexpected daemon instance")
	}
	if r.Relay != "" && (r.Relay != state.RelayURL || r.Account != state.AccountID) {
		return nil, errors.New("daemon account or relay changed")
	}
	if original && r.Detail == "installing_verified_binary" && !r.covers(state.Sessions) {
		return nil, errors.New("session ownership changed after admission")
	}
	if !original && r.Plan.Live() {
		var proof recovery
		base := filepath.Join(r.Home, ".pocketctl", "daemon-updates")
		if err := load(filepath.Join(r.dir(base), "recovered.json"), &proof); err != nil ||
			proof.Token != state.RuntimeInstanceToken || proof.Challenge != r.Challenge {
			return nil, errors.New("session recovery not confirmed")
		}
	}
	sum, err := digest(r.Executable)
	if err != nil || sum != sha {
		return nil, errors.New("running binary no longer matches snapshot")
	}
	ok, err := daemon.VerifyRuntimeIdentity(state.PID, state.RuntimeInstanceToken)
	if err != nil || !ok || !matchesImage(state.PID, r.Executable) {
		return nil, errors.New("process changed during runtime verification")
	}
	return state, nil
}
func candidate(base string, r *record) error {
	info, err := update.ResolveBinary(r.Target)
	if err != nil {
		return err
	}
	tmp, err := update.DownloadAndVerify(info)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	path := filepath.Join(r.dir(base), "candidate")
	if err = copyImage(tmp, path, info.SHA, 0700, nil); err != nil {
		return err
	}
	for _, probe := range []struct {
		args []string
		want string
	}{{[]string{"version"}, "pocketctl " + strings.TrimPrefix(r.Target, "v")}, {[]string{"daemon", "update-transaction", "protocol-version"}, "1"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		cmd := probeCommand(ctx, path, probe.args)
		out, err := cmd.Output()
		cancel()
		got := strings.TrimSpace(string(out))
		if len(probe.args) == 1 {
			got = strings.Replace(got, "pocketctl v", "pocketctl ", 1)
		}
		if err != nil || got != probe.want {
			return errors.New("candidate is incompatible with transactional update")
		}
	}
	// Keep protocol v1 interoperable with older updaters. Only a binary
	// explicitly supporting this handoff format may inherit live descriptors.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, probeErr := probeCommand(ctx, path, []string{"daemon", "update-transaction", "handoff-version"}).Output()
	r.HandoffSupported = probeErr == nil && strings.TrimSpace(string(out)) == "1"
	r.NewSHA = info.SHA
	return nil
}

func probeCommand(ctx context.Context, path string, args []string) *exec.Cmd {
	// Run only the official version and protocol probes with no writable
	// access to user data or inherited credentials. Fail closed if sandboxing
	// is unavailable. A transient Linux service dies even if its client exits.
	env := []string{"PATH=/usr/bin:/bin", "HOME=/nonexistent", "XDG_CONFIG_HOME=/nonexistent", "XDG_DATA_HOME=/nonexistent", "TMPDIR=/nonexistent"}
	if runtime.GOOS == "darwin" {
		profile := "(version 1)(allow default)(deny file-write*)(deny network*)(deny process-fork)"
		cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", append([]string{"-p", profile, path}, args...)...)
		cmd.Dir = "/"
		cmd.Env = env
		return cmd
	}
	opts := []string{"--user", "--wait", "--pipe", "--quiet", "--collect", "--property=RuntimeMaxSec=10s", "--property=PrivateUsers=yes", "--property=ProtectSystem=strict", "--property=ProtectHome=read-only", "--property=NoNewPrivileges=yes", "--property=PrivateNetwork=yes", "--property=SystemCallFilter=~@network-io", "--property=SystemCallErrorNumber=EPERM", "--property=WorkingDirectory=/", "--", "/usr/bin/env", "-i"}
	opts = append(opts, env...)
	kind := "protocol"
	if len(args) == 1 {
		kind = "version"
	} else if args[2] == "handoff-version" {
		kind = "handoff"
	}
	opts = append(opts, filepath.Join(filepath.Dir(path), "previous"), "daemon", "update-transaction", "probe-sandbox", kind)
	return exec.CommandContext(ctx, "/usr/bin/systemd-run", opts...)
}
