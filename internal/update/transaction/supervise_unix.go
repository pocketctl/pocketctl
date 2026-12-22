//go:build darwin || linux

package transaction

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/service"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/update"
)

const verifyBudget = 90 * time.Second

func gatePath() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(h, ".pocketctl", "daemon-updates", "cutover.json")
}

// A stat is sufficient on the command admission hot path. An unreadable
// barrier blocks admission until the original user restores access.
func InProgress() bool { _, err := os.Lstat(gatePath()); return !os.IsNotExist(err) }
func (r *record) release(base string) error {
	if err := r.removeGate(base, "probe.json"); err != nil {
		return err
	}
	return r.removeGate(base, "cutover.json")
}
func (r *record) removeGate(base, name string) error {
	path := filepath.Join(base, name)
	var b barrier
	if err := load(path, &b); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	if b.ID != r.ID {
		return nil
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return syncDir(base)
}
func (r *record) finish(base, phase, detail string) error {
	if phase == "failed" && r.Elevated && r.NewSHA != "" {
		// A session may have arrived while the operator was authorizing. Cancel
		// the unused pair promptly so the next task can enroll independently.
		if p, err := readPermit(brokerDir(r.Executable, r.ID)); err == nil && !p.TargetMismatch(r) && p.State == "armed" {
			_ = r.protected('r')
		}
	}
	if err := r.transition(base, phase, detail); err != nil {
		return err
	}
	return r.release(base)
}
func (r *record) swap(base string, rollback bool) error {
	source, expected, sha := "candidate", r.OldSHA, r.NewSHA
	act := byte('a')
	if rollback {
		source, expected, sha = "previous", r.NewSHA, r.OldSHA
		act = 'r'
	}
	if r.Elevated {
		return r.protected(act)
	}
	// Local policy or ACLs can change while authorization or cutover waits.
	// Recheck before accepting even an already-installed replay.
	elevated, err := eligible(r.Executable)
	if err != nil {
		return err
	}
	if elevated {
		return errors.New("direct installation now requires elevation")
	}
	info, err := os.Lstat(r.Executable)
	if err != nil || !safeMode(info) {
		return errors.New("unsafe installed binary")
	}
	st := info.Sys().(*syscall.Stat_t)
	if st.Uid != r.BinaryUID || st.Gid != r.BinaryGID || info.Mode().Perm() != r.Mode {
		return errors.New("installed ownership or mode changed")
	}
	actual, err := digest(r.Executable)
	if err != nil {
		return err
	}
	if actual == sha {
		return nil
	}
	if actual != expected {
		return errors.New("installed binary changed outside the transaction")
	}
	return copyImage(filepath.Join(r.dir(base), source), r.Executable, sha, r.Mode, st)
}
func (r *record) rollback(base, reason string, now time.Time) error {
	r.Deadline = now.Add(verifyBudget)
	return r.transition(base, "rolling_back", reason)
}

// The worker calls only these four host operations during a cutover. Tests
// exercise interrupted transactions without starting any installed service.
type serviceOps struct {
	healthy  func(string, string, bool) (*daemon.DaemonState, error)
	settings func() error
	swap     func(string, bool) error
	restart  func() error
}

func (r *record) step(base string, now time.Time) error {
	return r.stepWith(base, now, serviceOps{r.healthy, r.verifySettings, r.swap, func() error {
		// The live daemon watches the durable switch intent. Exec retains
		// its service PID, process group, and children under both supervisors.
		if r.Plan.Live() {
			if r.RollbackStarts < 2 {
				return nil
			}
			// A slow or unconfirmed daemon may still own live pipes. Only
			// ask the service manager for recovery if it has actually exited.
			if s, err := service.Status(); err != nil || s.Running {
				return nil
			}
		}
		return restartDaemon()
	}})
}
func (r *record) stepWith(base string, now time.Time, ops serviceOps) error {
	if r.waiting() {
		return r.awaitReadiness(base, now)
	}
	switch r.Phase {
	case "queued":
		return r.transition(base, "preparing", "")
	case "awaiting_authorization":
		p, err := readPermit(brokerDir(r.Executable, r.ID))
		if os.IsNotExist(err) {
			if now.After(r.Deadline) {
				return r.finish(base, "failed", "authorization_expired")
			}
			return nil
		}
		if err == nil && p.ID == r.ID && !p.TargetMismatch(r) && p.State == "enrolled" && now.Before(r.Deadline) {
			return nil
		}
		if err != nil || p.ID != r.ID || p.TargetMismatch(r) || p.State != "armed" {
			return r.finish(base, "failed", "invalid_local_authorization")
		}
		fallthrough
	case "preparing":
		if r.NewSHA == "" {
			return errors.New("candidate not prepared")
		}
		if r.Detail == "waiting_for_protected_recovery" {
			p, err := readPermit(brokerDir(r.Executable, r.ID))
			if err != nil || p.ID != r.ID || p.TargetMismatch(r) {
				return r.finish(base, "failed", "invalid_local_authorization")
			}
			if p.State == "enrolled" && now.Before(p.Deadline) {
				return nil
			}
			if p.State != "armed" {
				return r.finish(base, "failed", "protected_recovery_unavailable")
			}
		}
		return r.beginCutover(base, now)
	case "switching":
		// Write the switching intent before renaming the binary. If the
		// worker crashes after rename, recover by inspecting its digest.
		if now.After(r.Deadline) {
			if r.Detail == "waiting_for_idle_host" {
				return r.finish(base, "failed", "idle_check_timeout")
			}
			return r.rollback(base, "cutover_timeout", now)
		}
		if r.Detail == "waiting_for_idle_host" {
			var a receipt
			if err := load(filepath.Join(r.dir(base), "admission.json"), &a); os.IsNotExist(err) {
				return r.ensureGate(base)
			} else if err != nil {
				return err
			}
			if a.barrier != r.challenge(false) {
				return r.ensureGate(base)
			}
			if a.Busy || a.Plan.Wait != "" || a.Plan.Live() && !r.HandoffSupported {
				if r.Challenge == "" {
					return r.finish(base, "failed", "active_sessions")
				}
				return r.probe(base, now)
			}
			r.Plan = a.Plan
			r.Detail = "installing_verified_binary"
			if _, err := ops.healthy(r.Source, r.OldSHA, true); err != nil {
				return r.finish(base, "failed", "source_changed_before_switch")
			}
			if err := r.store(base); err != nil {
				return err
			}
		}
		if r.Detail == "installing_verified_binary" {
			sum, err := digest(r.Executable)
			if err != nil {
				return err
			}
			if sum == r.OldSHA {
				if _, err := ops.healthy(r.Source, r.OldSHA, true); err != nil {
					return r.finish(base, "failed", "source_changed_before_switch")
				}
			} else if sum != r.NewSHA {
				return r.finish(base, "needs_attention", "installed_image_changed")
			}
			candidatePath := filepath.Join(r.dir(base), "candidate")
			if sum == r.NewSHA {
				candidatePath = r.Executable
			}
			release, guardErr := update.GuardCodexUpdate(r.Home, candidatePath, r.NewSHA)
			if guardErr != nil {
				detail := "codex_handoff_check_failed"
				if errors.Is(guardErr, update.ErrCodexHandoffIncompatible) {
					detail = "codex_handoff_incompatible"
				}
				if sum == r.NewSHA {
					return r.rollback(base, detail, now)
				}
				return r.finish(base, "failed", detail)
			}
			defer release()
			if err := ops.swap(base, false); err != nil {
				return r.rollback(base, "candidate_install_failed", now)
			}
			if err := ops.settings(); err != nil {
				return r.rollback(base, "configuration_changed", now)
			}
			r.Deadline = now.Add(verifyBudget)
			if err = r.transition(base, "switching", "candidate_start_requested"); err != nil {
				return err
			}
			if err = ops.restart(); err != nil {
				return r.rollback(base, "candidate_restart_failed", now)
			}
		}
		if _, err := ops.healthy(r.Target, r.NewSHA, false); err == nil {
			return r.transition(base, "verifying", "waiting_for_relay")
		}
		return nil
	case "verifying":
		if r.Confirmed {
			return r.completeConfirmed(base)
		}
		if now.After(r.Deadline) {
			return r.rollback(base, "relay_confirmation_timeout", now)
		}
		if _, err := ops.healthy(r.Target, r.NewSHA, false); err != nil {
			return r.rollback(base, "candidate_health_lost", now)
		}
	case "rolling_back":
		// A replay can finish an interrupted atomic replacement but cannot
		// initiate another logical rollback or restart loop.
		if r.RollbackStarts == 0 {
			if err := ops.swap(base, true); err != nil {
				// The root worker may still be restoring the image after our
				// acknowledgement deadline. Keep the admission barrier and
				// reconcile its durable permit before restarting the service.
				if r.Elevated && !errors.Is(err, errProtectedConflict) {
					return nil
				}
				return r.finish(base, "needs_attention", "rollback_install_failed")
			}
		}
		if _, err := ops.healthy(r.Source, r.OldSHA, false); err == nil {
			return r.finish(base, "restored", "waiting_for_relay")
		}
		if r.RollbackStarts < 2 && !now.Before(r.RetryRestartAfter) {
			if err := ops.settings(); err != nil {
				return r.finish(base, "needs_attention", "configuration_changed")
			}
			r.RollbackStarts++
			r.Deadline = now.Add(verifyBudget)
			r.RetryRestartAfter = now.Add(20 * time.Second)
			if err := r.store(base); err != nil {
				return err
			}
			// A crash after recording the attempt but before the supervisor call
			// leaves one bounded retry. A crash after the call checks health first.
			_ = ops.restart()
		}
		if now.After(r.Deadline) {
			return r.finish(base, "needs_attention", "restored_service_unhealthy")
		}
	}
	return nil
}
func supervise(id string) error {
	base, err := baseDir()
	if err != nil {
		return err
	}
	owner, err := lock(filepath.Join(base, id), "worker.lock")
	if err != nil {
		return err
	}
	defer owner.Close()
	watch := policyWatch{path: markerPath(os.Getuid())}
	for {
		l, err := lock(base, "lock")
		if err != nil {
			return err
		}
		r, err := journal(base, id)
		if err != nil {
			l.Close()
			return err
		}
		if r.terminal() || r.Phase == "needs_attention" || r.Phase == "restored" {
			err = r.release(base)
			l.Close()
			if err != nil {
				return err
			}
			j, err := worker(id, filepath.Join(r.dir(base), "previous"), false)
			if err != nil {
				return err
			}
			if err = j.retire(); err != nil {
				return err
			}
			if r.Phase != "needs_attention" {
				_ = os.Remove(filepath.Join(r.dir(base), "candidate"))
				_ = os.Remove(filepath.Join(r.dir(base), "previous"))
			}
			return j.leave()
		}
		if r.Phase == "preparing" && r.Detail == "requesting_authorization" {
			l.Close()
			now := time.Now()
			granted := now.Before(r.WaitUntil) && watch.due(now) && tryDelegated(base, &r) == nil
			l, err = lock(base, "lock")
			if err != nil {
				return err
			}
			r.Deadline = r.WaitUntil
			if granted {
				err = r.transition(base, "preparing", "waiting_for_protected_recovery")
			} else {
				err = r.transition(base, "awaiting_authorization", "local_sudo_required")
			}
			l.Close()
		} else if r.retryAuthorization(time.Now(), &watch) {
			// Never regress the phase reported to Relay. The next step reads
			// the durable permit regardless of the sudo exit status.
			l.Close()
			if _, e := r.healthy(r.Source, r.OldSHA, true); e == nil && time.Now().Before(r.Deadline) {
				_ = tryDelegated(base, &r)
			}
		} else if r.Phase == "preparing" && r.NewSHA == "" {
			l.Close() // Downloads may take minutes. Status and replay must stay responsive.
			err = candidate(base, &r)

			l, lockErr := lock(base, "lock")
			if lockErr != nil {
				return lockErr
			}
			if err != nil {
				err = r.finish(base, "failed", "candidate_verification_failed")
			} else {
				r.WaitUntil = r.Deadline
				err = r.probe(base, time.Now())
			}
			l.Close()
		} else {
			err = r.step(base, time.Now())
			l.Close()
		}
		if err != nil {
			return err
		}
		if r.waiting() && r.Detail != "checking_sessions" {
			time.Sleep(3 * time.Second)
		} else {
			time.Sleep(time.Second)
		}
	}
}
func (r *record) completeConfirmed(base string) error {
	if r.Elevated {
		if err := r.protected('c'); err != nil {
			// The Relay proof is already durable. The broker may commit while
			// its acknowledgement is delayed; await its recorded outcome.
			if errors.Is(err, errProtectedConflict) {
				return r.rollback(base, "protected_confirmation_failed", time.Now())
			}
			return nil
		}
	}
	return r.finish(base, "succeeded", "")
}
func Confirm(id, target string) (string, string) {
	return ConfirmSessions(id, target, nil)
}

func ConfirmSessions(id, target string, sm *session.SessionManager) (string, string) {
	if !validID(id) || !validTag(target) {
		return "failed", "invalid_update_intent"
	}
	base, err := baseDir()
	if err != nil {
		return "retry_later", "journal_unavailable"
	}
	return confirmWithSessions(base, id, target, sm)
}

func confirmAt(base, id, target string) (string, string) {
	return confirmWithSessions(base, id, target, nil)
}

func confirmWithSessions(base, id, target string, sm *session.SessionManager) (string, string) {
	l, err := lock(base, "lock")
	if err != nil {
		return "retry_later", "journal_unavailable"
	}
	defer l.Close()
	r, err := journal(base, id)
	if err != nil {
		return "retry_later", "journal_unavailable"
	}
	if r.Target != target {
		return "failed", "task_intent_changed"
	}
	return r.confirmRuntime(base, sm, r.healthy)
}

func (r *record) confirmRuntime(base string, sm *session.SessionManager, healthy func(string, string, bool) (*daemon.DaemonState, error)) (string, string) {
	ver, sha, result := r.Target, r.NewSHA, "succeeded"
	switch r.Phase {
	case "verifying":
		if time.Now().After(r.Deadline) {
			return r.Phase, "confirmation_expired"
		}
	case "needs_attention":
		// Only a late, complete recovery of the original image may close
		// this particular timeout. Never retry a swap or restart here.
		if r.Detail != "restored_service_unhealthy" || sm == nil || r.RollbackStarts == 0 {
			return r.Phase, r.Detail
		}
		if err := r.proveLateRecovery(base, sm); err != nil {
			return r.Phase, r.Detail
		}
		fallthrough
	case "restored":
		ver, sha, result = r.Source, r.OldSHA, "rolled_back"
	default:
		return r.Phase, r.Detail
	}
	st, err := healthy(ver, sha, false)
	if err != nil || st.PID != os.Getpid() {
		if r.Phase == "needs_attention" {
			return r.Phase, r.Detail
		}
		return r.Phase, "runtime_confirmation_rejected"
	}
	if result == "succeeded" {
		// Persist proof before releasing the privileged rollback guard. A crash
		// between the two durable journals can be completed without a new relay.
		r.Confirmed = true
		if err := r.store(base); err != nil {
			return r.Phase, "journal_unavailable"
		}
		if err := r.completeConfirmed(base); err != nil {
			return "retry_later", "local_confirmation_pending"
		}
		return r.Phase, r.Detail
	}
	if err := r.finish(base, result, ""); err != nil {
		return "retry_later", "journal_unavailable"
	}
	return result, ""
}
func authorize(id string) error {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return errors.New("local authorization requires a controlling terminal")
	}
	tty.Close()
	base, err := baseDir()
	if err != nil {
		return err
	}
	r, err := journal(base, id)
	if err != nil {
		return err
	}
	if r.Phase != "awaiting_authorization" || !r.Elevated {
		return errors.New("transaction is not awaiting local authorization")
	}
	exe, err := update.ExecutablePath()
	if err != nil || exe != r.Executable || !rootTarget(exe) {
		return errors.New("run the installed PocketCtl executable")
	}
	if err := trustedRootPath(exe); err != nil {
		return err
	}
	if _, err = r.healthy(r.Source, r.OldSHA, true); err != nil {
		return err
	}
	in, err := os.Open(filepath.Join(r.dir(base), "candidate"))
	if err != nil {
		return err
	}
	defer in.Close()
	fmt.Fprintf(os.Stderr, "Authorize PocketCtl %s → %s for this host (task %s), including automatic restoration of %s.\n", r.Source, r.Target, id, r.Source)
	cmd := exec.Command("/usr/bin/sudo", "--", exe, "daemon", "update-transaction", "install-authorize", id, r.Target, r.OldSHA)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = in, os.Stdout, os.Stderr
	return cmd.Run()
}
func Command(args []string, installedVersion string) error {
	if len(args) == 2 && args[0] == "probe-sandbox" {
		return sandboxProbe(args[1])
	}
	if len(args) == 2 && args[0] == "install-policy" {
		return installPolicy(args[1])
	}
	if len(args) == 1 && args[0] == "install-enroll" {
		return delegatedEnroll(installedVersion)
	}
	if len(args) == 1 && (args[0] == "protocol-version" || args[0] == "handoff-version") {
		fmt.Println("1")
		return nil
	}
	if len(args) >= 2 && validID(args[1]) {
		switch args[0] {
		case "authorize":
			if len(args) == 2 {
				return authorize(args[1])
			}
		case "supervise":
			if len(args) == 2 {
				return supervise(args[1])
			}
		case "install-supervise":
			if len(args) == 2 {
				return rootSupervise(args[1])
			}
		case "install-authorize":
			if len(args) == 4 {
				return rootEnroll(args[1], args[2], args[3], installedVersion, os.Stdin)
			}
		}
	}
	return errors.New("usage: pocketctl daemon update-transaction authorize <task-uuid>")
}
