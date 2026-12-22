//go:build linux || darwin

package transaction

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/session"
)

func fixture(t *testing.T) (base string, r record) {
	t.Helper()
	base = t.TempDir()
	r = record{Home: t.TempDir(), ID: "7362417c-eaab-46b8-8997-a4612836e389", Phase: "switching", Detail: "waiting_for_idle_host", InitialToken: "original", Source: "0.1.0", Target: "v0.2.0", Mode: 0700, Deadline: time.Now().Add(time.Minute)}
	dir := r.dir(base)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	r.Executable = filepath.Join(base, "pocketctl")
	for name, content := range map[string]string{r.Executable: "old", filepath.Join(dir, "previous"): "old", filepath.Join(dir, "candidate"): "official candidate"} {
		if err := os.WriteFile(name, []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(r.Executable)
	if err != nil {
		t.Fatal(err)
	}
	st := info.Sys().(*syscall.Stat_t)
	r.BinaryUID, r.BinaryGID = st.Uid, st.Gid
	r.OldSHA, _ = digest(r.Executable)
	r.NewSHA, _ = digest(filepath.Join(dir, "candidate"))
	if err = r.gate(base); err != nil {
		t.Fatal(err)
	}
	return
}

// Direct installation policy disallows world-writable ancestors. Use a
// private directory under the account's home for the executable, separate
// from both the actual installed binary and the temporary journal.
func directInstallFixture(t *testing.T) (string, record) {
	t.Helper()
	base, r := fixture(t)
	h, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(h, ".pocketctl-direct-install-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	r.Executable = filepath.Join(dir, "pocketctl")
	if err := copyImage(filepath.Join(r.dir(base), "previous"), r.Executable, r.OldSHA, r.Mode, nil); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(r.Executable)
	if err != nil {
		t.Fatal(err)
	}
	st := fi.Sys().(*syscall.Stat_t)
	r.BinaryUID, r.BinaryGID = st.Uid, st.Gid
	return base, r
}

func TestRemoteUpdateRollbackRestoresKnownImageWithoutRelay(t *testing.T) {
	base, r := directInstallFixture(t)
	if err := save(filepath.Join(r.dir(base), "admission.json"), receipt{barrier: r.challenge(false)}, 0600); err != nil {
		t.Fatal(err)
	}
	// Mark the running executable at service restart, separately from the
	// image currently installed on disk.
	running := r.OldSHA
	starts := 0
	ops := serviceOps{
		healthy: func(tag, sha string, original bool) (*daemon.DaemonState, error) {
			if running != sha || original != (starts == 0) {
				return nil, errors.New("runtime mismatch")
			}
			return &daemon.DaemonState{}, nil
		},
		settings: func() error { return nil }, swap: r.swap,
		restart: func() error { starts++; running, _ = digest(r.Executable); return nil },
	}
	now := time.Now()
	for _, tc := range []struct {
		at    time.Time
		phase string
	}{{now, "verifying"}, {now.Add(2 * time.Minute), "rolling_back"}, {now.Add(2 * time.Minute), "rolling_back"}, {now.Add(2 * time.Minute), "restored"}} {
		if err := r.stepWith(base, tc.at, ops); err != nil {
			t.Fatal(err)
		}
		if r.Phase != tc.phase {
			t.Fatalf("phase %s, want %s", r.Phase, tc.phase)
		}
		// Recover from disk before every subsequent step.
		var disk record
		if err := load(filepath.Join(r.dir(base), "journal.json"), &disk); err != nil {
			t.Fatal(err)
		}
		r = disk
	}
	if running != r.OldSHA || starts != 2 || r.RollbackStarts != 1 {
		t.Fatalf("restoration running=%s starts=%d rollbackStarts=%d", running, starts, r.RollbackStarts)
	}
	if _, err := os.Stat(filepath.Join(base, "cutover.json")); !os.IsNotExist(err) {
		t.Fatalf("cutover barrier remains: %v", err)
	}
}
func TestRemoteUpdateGateDeniesActiveOrUnprovenHostBeforeMutation(t *testing.T) {
	for _, busy := range []bool{true, false} {
		t.Run(fmt.Sprint(busy), func(t *testing.T) {
			base, r := fixture(t)
			now := time.Now()
			if busy {
				if err := save(filepath.Join(r.dir(base), "admission.json"), receipt{barrier: r.challenge(false), Busy: true}, 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				r.Deadline = now.Add(-time.Second)
			}
			if err := r.stepWith(base, now, serviceOps{}); err != nil {
				t.Fatal(err)
			}
			if r.Phase != "failed" {
				t.Fatal(r.Phase)
			}
			sum, _ := digest(r.Executable)
			if sum != r.OldSHA {
				t.Fatal("mutated active host")
			}
		})
	}
}
func TestRemoteUpdateRefusesUnexpectedImagesAndPreservesOwnerMode(t *testing.T) {
	base, r := directInstallFixture(t)
	dir := r.dir(base)
	if err := os.WriteFile(filepath.Join(dir, "candidate"), []byte("bad"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, false); err == nil {
		t.Fatal("accepted corrupt candidate")
	}
	sum, _ := digest(r.Executable)
	if sum != r.OldSHA {
		t.Fatal("lost old image")
	}
	if err := os.WriteFile(r.Executable, []byte("manual upgrade"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, true); err == nil {
		t.Fatal("overwrote unrelated change")
	}
	if err := os.WriteFile(r.Executable, []byte("old"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "candidate"), []byte("official candidate"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, false); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(r.Executable)
	if fi.Mode().Perm() != r.Mode || fi.Sys().(*syscall.Stat_t).Uid != r.BinaryUID || fi.Sys().(*syscall.Stat_t).Gid != r.BinaryGID {
		t.Fatal("binary attributes changed")
	}
}
func TestRemoteUpdatePrivilegedJournalCommandsAreBounded(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	p := permit{State: "enrolled", Deadline: now.Add(time.Minute)}
	for _, tc := range []struct {
		cmd  byte
		when time.Time
		want string
	}{{'-', now, "armed"}, {'c', now, "armed"}, {'!', now, "armed"}, {'a', now.Add(time.Hour), "expired"}} {
		if err := brokerStep("", dir, &p, tc.cmd, tc.when); err != nil {
			t.Fatal(err)
		}
		if p.State != tc.want {
			t.Fatal(p.State, tc.want)
		}
	}
	p.State = "applied"
	if err := brokerStep("", dir, &p, 'c', now.Add(time.Hour)); err != nil || p.State != "restoring" {
		t.Fatal(p.State, err)
	}
}
func TestRemoteUpdateStrictIntentAndSessionStates(t *testing.T) {
	for _, tag := range []string{"v01.0.0", "1.0.0", "v1.2.3+dev", "v1.2.3-x", "https://example.com", "../../bin/sh"} {
		if validTag(tag) {
			t.Fatal(tag)
		}
	}
	if !validTag("v1.2.3") || validID("../foo") || validID("00000000-0000-0000-0000-000000000000") {
		t.Fatal("intent validation")
	}
	r := record{}
	if !r.covers([]daemon.SessionState{{Status: "completed"}, {Status: "disconnected"}}) || r.covers([]daemon.SessionState{{Status: "idle"}}) {
		t.Fatal("session admission mismatch")
	}
}
func TestRemoteUpdateNativeJobUsesPreviousImageAndRestartsOnCrash(t *testing.T) {
	_, r := fixture(t)
	for _, root := range []bool{true, false} {
		j, err := worker(r.ID, "/root-controlled/previous", root)
		if err != nil {
			t.Fatal(err)
		}
		body := j.definition()
		if !strings.Contains(body, "/root-controlled/previous") || !strings.Contains(body, r.ID) || strings.Contains(body, "/bin/sh") || (!strings.Contains(body, "SuccessfulExit") && !strings.Contains(body, "Restart=on-failure")) {
			t.Fatal(body)
		}
	}
}

func TestRemoteUpdateLinuxOrDarwinMappedProcessIsTheCurrentFile(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	if !sameUser(os.Getpid()) || !matchesImage(os.Getpid(), path) {
		t.Fatalf("kernel did not identify test binary %s", path)
	}
	if matchesImage(os.Getpid(), filepath.Join(t.TempDir(), "different")) {
		t.Fatal("accepted an unrelated process image")
	}
}
func TestRemoteUpdateDelegatedHeaderCannotSupplyPathsOrFreeformCommands(t *testing.T) {
	id := "7362417c-eaab-46b8-8997-a4612836e389"
	sha := strings.Repeat("f", 64)
	header := id + " v1.2.3 " + sha + "\n"
	reader := bufio.NewReaderSize(strings.NewReader(header+"candidate"), 512)
	a, b, c, err := enrollmentHeader(reader)
	if err != nil || a != id || b != "v1.2.3" || c != sha {
		t.Fatal(a, b, c, err)
	}
	rest, _ := reader.ReadString('\n')
	if rest != "candidate" {
		t.Fatal("consumed candidate bytes")
	}
	for _, bad := range []string{strings.Repeat("x", 513), id + " /bin/sh " + sha + "\n", id + " v1.2.3 " + sha + " /tmp/input\n"} {
		_, _, _, err := enrollmentHeader(bufio.NewReaderSize(strings.NewReader(bad), 512))
		if err == nil {
			t.Fatal("accepted invalid enrollment")
		}
	}
}
func TestRemoteUpdateProtectedRecoveryUsesOnlyApprovedPairAfterCrash(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	p := permit{ID: "7362417c-eaab-46b8-8997-a4612836e389", Old: "known original", New: "official candidate", State: "armed", Deadline: now.Add(time.Minute)}
	var actions []string
	replace := func(sha string) error { actions = append(actions, sha); return nil }
	for _, tc := range []struct {
		cmd   byte
		at    time.Time
		state string
	}{{'a', now, "applied"}, {'c', now.Add(7 * time.Minute), "restoring"}, {'a', now.Add(7 * time.Minute), "restored"}, {'a', now.Add(8 * time.Minute), "restored"}} {
		if err := brokerStepWith(dir, &p, tc.cmd, tc.at, replace); err != nil {
			t.Fatal(err)
		}
		var err error
		p, err = readPermit(dir)
		if err != nil || p.State != tc.state {
			t.Fatal(p.State, tc.state, err)
		}
	}
	if strings.Join(actions, ",") != "official candidate,known original" {
		t.Fatal(actions)
	}
}

func TestRemoteUpdateReplayKeepsOriginalFailureAndIntent(t *testing.T) {
	base, r := fixture(t)
	r.Home = filepath.Dir(filepath.Dir(base))
	r.UID = os.Getuid()
	r.Worker = true
	r.Phase = "verifying"
	if err := r.store(base); err != nil {
		t.Fatal(err)
	}
	if p, _ := requestAt(base, r.ID, r.Source, r.Target, true); p != "verifying" {
		t.Fatalf("busy replay overwrote task: %s", p)
	}
	if p, d := requestAt(base, r.ID, r.Source, "v9.0.0", false); p != "failed" || d != "task_intent_changed" {
		t.Fatal(p, d)
	}
	id := "dcb59632-b22a-4c70-9cc4-f26224ac562b"
	if p, d := requestAt(base, id, r.Source, r.Target, false); p != "failed" || d != "another_update_active" {
		t.Fatal(p, d)
	}
	if err := r.transition(base, "succeeded", ""); err != nil {
		t.Fatal(err)
	}
	if p, d := requestAt(base, id, r.Source, r.Target, false); p != "failed" || d != "another_update_active" {
		t.Fatalf("a rejected task was restarted: %s %s", p, d)
	}
}

func TestRemoteUpdateLocalAndRemoteAdmissionsExcludeEachOther(t *testing.T) {
	base, r := fixture(t)
	release, err := beginLocalAt(base)
	if err != nil {
		t.Fatal(err)
	}
	id := "dcb59632-b22a-4c70-9cc4-f26224ac562b"
	if p, d := requestAt(base, id, r.Source, r.Target, false); p != "failed" || d != "local_update_active" {
		t.Fatal(p, d)
	}
	if _, err = beginLocalAt(base); err == nil {
		t.Fatal("second local updater admitted")
	}
	release()
	r.Home = filepath.Dir(filepath.Dir(base))
	r.UID = os.Getuid()
	r.Phase = "awaiting_authorization"
	if err = r.store(base); err != nil {
		t.Fatal(err)
	}
	if _, err = beginLocalAt(base); err == nil {
		t.Fatal("local install admitted during remote authorization")
	}
}
func TestRemoteUpdateDarwinPreflightDeniesFilesystemWrite(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("uses Apple's sandbox on an isolated fixture")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	path := filepath.Join(t.TempDir(), "may-not-create")
	if err := probeCommand(ctx, "/usr/bin/touch", []string{path}).Run(); err == nil {
		t.Fatal("candidate could write host data")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if out, err := probeCommand(ctx, "/bin/echo", []string{"probe"}).Output(); err != nil || string(out) != "probe\n" {
		t.Fatal(string(out), err)
	}
}

func TestProtectedRollbackWaitsForDurableRestoreBeforeRestart(t *testing.T) {
	base, r := fixture(t)
	now := time.Now()
	r.Elevated = true
	if err := r.rollback(base, "candidate_restart_failed", now); err != nil {
		t.Fatal(err)
	}
	// The root worker is delayed beyond both the mailbox and the original
	// health deadlines. The dead candidate must not be started again.
	permitDir := brokerDir(r.Executable, r.ID)
	starts := 0
	ops := serviceOps{
		swap:     func(string, bool) error { return context.DeadlineExceeded },
		settings: func() error { return nil },
		restart:  func() error { starts++; return nil },
		healthy: func(tag, sha string, original bool) (*daemon.DaemonState, error) {
			if starts == 1 && tag == r.Source && sha == r.OldSHA && !original {
				return &daemon.DaemonState{}, nil
			}
			return nil, errors.New("candidate is down")
		},
	}
	late := now.Add(5 * time.Minute)
	if err := r.stepWith(base, late, ops); err != nil || r.Phase != "rolling_back" || starts != 0 {
		t.Fatalf("late acknowledgement ended recovery: %v phase=%s restarts=%d", err, r.Phase, starts)
	}
	if _, err := os.Stat(filepath.Join(base, "cutover.json")); err != nil {
		t.Fatal("lost cutover barrier:", err)
	}
	if err := load(filepath.Join(r.dir(base), "journal.json"), &r); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(permitDir, 0700); err != nil {
		t.Fatal(err)
	}
	p := permit{ID: r.ID, Tag: r.Target, Old: r.OldSHA, New: r.NewSHA, State: "restored", UID: r.UID}
	if err := p.save(permitDir); err != nil {
		t.Fatal(err)
	}
	ops.swap = r.swap
	if err := r.stepWith(base, late, ops); err != nil || starts != 1 || !r.Deadline.After(late) || r.Phase != "rolling_back" {
		t.Fatalf("failed to restart after protected restore: %v phase=%s restarts=%d", err, r.Phase, starts)
	}
	if err := r.stepWith(base, late.Add(time.Second), ops); err != nil || r.Phase != "restored" || starts != 1 {
		t.Fatalf("failed to verify restored service: %v phase=%s restarts=%d", err, r.Phase, starts)
	}
}

func TestUpdateStatusRetriesUnreadableJournalWithoutEndingTask(t *testing.T) {
	base, r := fixture(t)
	r.UID, r.Home, r.Phase = os.Getuid(), filepath.Dir(filepath.Dir(base)), "restored"
	if err := r.store(base); err != nil {
		t.Fatal(err)
	}
	// An inaccessible lock path must not generate an irreversible failure
	// receipt, even when the Relay is asking the restored daemon to confirm.
	lockPath := filepath.Join(base, "lock")
	if err := os.Mkdir(lockPath, 0700); err != nil {
		t.Fatal(err)
	}
	if phase, _ := requestAt(base, r.ID, r.Source, r.Target, false); phase != "retry_later" {
		t.Fatal("request reported", phase)
	}
	if phase, _ := confirmAt(base, r.ID, r.Target); phase != "retry_later" {
		t.Fatal("confirmation reported", phase)
	}
	if err := os.Remove(lockPath); err != nil {
		t.Fatal(err)
	}
	if phase, _ := requestAt(base, r.ID, r.Source, r.Target, false); phase != "restored" {
		t.Fatal("lost durable restored state", phase)
	}
}

func TestProtectedRollbackRejectsDurableImageConflict(t *testing.T) {
	base, r := fixture(t)
	r.Elevated, r.Phase = true, "rolling_back"
	p := permit{ID: r.ID, Tag: r.Target, Old: r.OldSHA, New: r.NewSHA, State: "needs_attention", UID: r.UID}
	dir := brokerDir(r.Executable, r.ID)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := p.save(dir); err != nil {
		t.Fatal(err)
	}
	if err := r.stepWith(base, time.Now(), serviceOps{swap: r.swap}); err != nil || r.Phase != "needs_attention" {
		t.Fatalf("invalid protected image permit: %v, %s", err, r.Phase)
	}
}

func TestDirectCutoverRechecksInstallDirectoryControl(t *testing.T) {
	base, r := directInstallFixture(t)
	if _, err := eligible(r.Executable); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(r.Executable)
	if err := os.Chmod(dir, 0775); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, false); err == nil {
		t.Fatal("installed candidate after the directory became group-writable")
	}
	if sha, err := digest(r.Executable); err != nil || sha != r.OldSHA {
		t.Fatal("original image changed", sha, err)
	}
}

func TestRemoteUpdateChecksCodexHandoffBeforeSwap(t *testing.T) {
	base, r := fixture(t)
	state := &daemon.CodexAppServerState{PID: os.Getpid(), Generation: 3}
	if err := daemon.WriteCodexAppServerStateAt(filepath.Join(r.Home, ".pocketctl", "codex-app-server.state.draining.3"), state); err != nil {
		t.Fatal(err)
	}
	if err := save(filepath.Join(r.dir(base), "admission.json"), receipt{barrier: r.challenge(false)}, 0600); err != nil {
		t.Fatal(err)
	}
	ops := serviceOps{healthy: func(string, string, bool) (*daemon.DaemonState, error) { return &daemon.DaemonState{}, nil }, swap: func(string, bool) error { t.Fatal("incompatible image swapped"); return nil }, restart: func() error { t.Fatal("service restarted"); return nil }}
	if err := r.stepWith(base, time.Now(), ops); err != nil {
		t.Fatal(err)
	}
	if r.Phase != "failed" || r.Detail != "codex_handoff_incompatible" {
		t.Fatalf("status %s / %s", r.Phase, r.Detail)
	}
	if got, err := digest(r.Executable); err != nil || got != r.OldSHA {
		t.Fatalf("installation changed: %v", err)
	}
}

func TestRemoteUpdateWaitsWithoutFenceThenRechecksLateAdmissions(t *testing.T) {
	base, r := fixture(t)
	now := time.Now()
	r.Phase = "preparing"
	r.HandoffSupported = true
	r.WaitUntil = now.Add(time.Hour)
	if err := r.probe(base, now); err != nil {
		t.Fatal(err)
	}
	checkFence := func(want bool) {
		t.Helper()
		_, err := os.Stat(filepath.Join(base, "cutover.json"))
		if (err == nil) != want || (err != nil && !os.IsNotExist(err)) {
			t.Fatalf("fence want %v: %v", want, err)
		}
	}
	step := func(b barrier, plan session.UpdatePlan) {
		t.Helper()
		if err := save(filepath.Join(r.dir(base), "admission.json"), receipt{barrier: b, Plan: plan}, 0600); err != nil {
			t.Fatal(err)
		}
		if err := r.stepWith(base, now, serviceOps{}); err != nil {
			t.Fatal(err)
		}
	}
	first := r.challenge(true)
	step(first, session.UpdatePlan{Wait: "waiting_for_interaction"})
	if r.Detail != "waiting_for_interaction" || r.Challenge == first.Challenge {
		t.Fatalf("no fresh probe: %s", r.Detail)
	}
	checkFence(false)
	step(first, session.UpdatePlan{}) // stale reply
	checkFence(false)
	live := session.UpdatePlan{Servers: map[int]string{42: "birth"}}
	step(r.challenge(true), live)
	checkFence(true)
	step(r.challenge(false), session.UpdatePlan{Wait: "waiting_for_sessions"})
	checkFence(false)
	if r.Phase != "switching" || r.Detail != "checking_sessions" {
		t.Fatalf("late admission ended the job: %s %s", r.Phase, r.Detail)
	}
	r.HandoffSupported = false
	step(r.challenge(true), live)
	if r.Detail != "waiting_for_compatible_sessions" {
		t.Fatal(r.Detail)
	}
	checkFence(false)
	step(r.challenge(true), session.UpdatePlan{})
	checkFence(true)
	if got, _ := digest(r.Executable); got != r.OldSHA {
		t.Fatal("changed image before final admission")
	}
}

func TestRemoteUpdateWaitExpiresWithoutTouchingImage(t *testing.T) {
	base, r := fixture(t)
	now := time.Now()
	r.Phase = "preparing"
	r.WaitUntil = now.Add(time.Minute)
	if err := r.probe(base, now); err != nil {
		t.Fatal(err)
	}
	if err := r.stepWith(base, r.WaitUntil.Add(time.Second), serviceOps{}); err != nil {
		t.Fatal(err)
	}
	if r.Phase != "failed" || r.Detail != "session_wait_expired" {
		t.Fatalf("phase=%s detail=%s", r.Phase, r.Detail)
	}
	for _, name := range []string{"probe.json", "cutover.json"} {
		if _, err := os.Stat(filepath.Join(base, name)); !os.IsNotExist(err) {
			t.Fatal(name, err)
		}
	}
	if got, _ := digest(r.Executable); got != r.OldSHA {
		t.Fatal("changed image while waiting")
	}
}

func TestUpdateRecoveryUsesJournalAndFailsClosed(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	base := filepath.Join(home, ".pocketctl", "daemon-updates")
	r := record{ID: "7362417c-eaab-46b8-8997-a4612836e389", UID: os.Getuid(), Home: home, Challenge: "current",
		InitialToken: "first", Source: "v1.0.0", Target: "v1.1.0", Phase: "rolling_back", RollbackStarts: 2,
		Account: "owner", DaemonID: "machine", Relay: "relay", Deadline: time.Now().Add(time.Minute),
		Plan: session.UpdatePlan{Required: map[string]session.UpdateOwner{"12345678-original": {Agent: "codex", Kind: "codex-idle"}}}}
	if err := os.MkdirAll(r.dir(base), 0700); err != nil {
		t.Fatal(err)
	}
	if err := r.store(base); err != nil {
		t.Fatal(err)
	}
	if err := r.gate(base); err != nil {
		t.Fatal(err)
	}
	st := daemon.DaemonState{PID: os.Getpid(), DaemonID: r.DaemonID, AccountID: r.Account, RelayURL: r.Relay, Version: r.Source, RuntimeInstanceToken: "new"}
	if !strings.HasPrefix(daemon.StatePath(), home+string(filepath.Separator)) {
		t.Fatal("unexpected state path")
	}
	if err := daemon.WriteState(&st); err != nil {
		t.Fatal(err)
	}
	plan, deadline := StartupRecovery(st)
	if len(plan.Required) != 1 || !deadline.Equal(r.Deadline) {
		t.Fatalf("original plan not used: %+v", plan)
	}
	foreign := st
	foreign.AccountID = "other"
	if plan, _ := StartupRecovery(foreign); plan.Live() {
		t.Fatal("foreign plan")
	}
	sm := session.NewSessionManager(nil)
	if err := r.finish(base, "needs_attention", "restored_service_unhealthy"); err != nil {
		t.Fatal(err)
	}
	report := RecoveryStatus(r.ID, r.Target, sm)
	if report == nil || report.Total != 1 || report.Restored != 0 || report.Pending[0].ID != "12345678" {
		t.Fatal(report)
	}
	phase, detail := confirmWithSessions(base, r.ID, r.Target, sm)
	if phase != "needs_attention" || detail != "restored_service_unhealthy" {
		t.Fatal(phase, detail)
	}
	if _, err := os.Stat(filepath.Join(r.dir(base), "recovered.json")); !os.IsNotExist(err) {
		t.Fatal("false proof")
	}
	if err := r.transition(base, "needs_attention", "configuration_changed"); err != nil {
		t.Fatal(err)
	}
	if phase, d := confirmWithSessions(base, r.ID, r.Target, sm); phase != "needs_attention" || d != "configuration_changed" {
		t.Fatal(phase, d)
	}

	// Even with all original servers present, installation verification
	// must still agree. A late proof must not authorize any image change.
	identity, err := platform.ProcessStartIdentity(st.PID)
	if err != nil {
		t.Fatal(err)
	}
	r.Plan = session.UpdatePlan{Servers: map[int]string{st.PID: identity}}
	r.OldSHA = "known-original"
	if err := r.transition(base, "needs_attention", "restored_service_unhealthy"); err != nil {
		t.Fatal(err)
	}
	ok := false
	check := func(ver, sha string, original bool) (*daemon.DaemonState, error) {
		if ver != r.Source || sha != r.OldSHA || original {
			t.Fatal("wrong instance requested")
		}
		if !ok {
			return nil, errors.New("mismatched image")
		}
		return &st, nil
	}
	if phase, _ := r.confirmRuntime(base, sm, check); phase != "needs_attention" {
		t.Fatal(phase)
	}
	ok = true
	if phase, _ := r.confirmRuntime(base, sm, check); phase != "rolled_back" {
		t.Fatal(phase)
	}
	disk, err := journal(base, r.ID)
	if err != nil || disk.Phase != "rolled_back" || disk.RollbackStarts != 2 {
		t.Fatal(disk.Phase, err)
	}
	var proof recovery
	if err := load(filepath.Join(r.dir(base), "recovered.json"), &proof); err != nil || proof.Token != st.RuntimeInstanceToken || proof.Challenge != r.Challenge {
		t.Fatal("missing current proof")
	}
}
