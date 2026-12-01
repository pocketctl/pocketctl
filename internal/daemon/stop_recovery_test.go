package daemon

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/platform"
)

func TestStopRecoveryHonorsOwnerAndLegacyGeneration(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
	intent, err := BeginExplicitStopTransaction()
	if err != nil {
		t.Fatal(err)
	}
	lock, err := stopCommandLocker.Acquire(StopIntentPath() + ".owner.lock")
	if err != nil {
		t.Fatal(err)
	}
	if err := Stop(); !errors.Is(err, ErrStopInProgress) {
		t.Fatalf("concurrent stop: %v", err)
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	// Old versions wrote no command lock indicator; a stale PID can also
	// have been only partially written. The free instance locks are decisive.
	if err := os.WriteFile(PIDPath(), []byte("truncated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	got, exists, err := ObserveStopIntent()
	if err != nil || !exists || got.Status != StopIntentComplete || got.Token != intent.Token {
		t.Fatalf("resumed generation: %+v, exists=%v, err=%v", got, exists, err)
	}
}

func TestStopLimitsIdentityRetriesWithoutSignaling(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	t.Setenv("POCKETCTL_RUNTIME_DIR", dir)
	lock, _ := writeHeldRuntimeIdentity(t, dir)
	defer lock.Close()
	originalQuery, originalProc, settle := processStartIdentity, defaultProc, stopOwnershipSettlePeriod
	t.Cleanup(func() {
		processStartIdentity, defaultProc, stopOwnershipSettlePeriod = originalQuery, originalProc, settle
	})
	proc := &forcedDaemonProcess{alive: true}
	defaultProc, stopOwnershipSettlePeriod = proc, time.Millisecond
	failures := 0
	processStartIdentity = func(pid int) (string, error) {
		if _, active, err := ObserveStopIntent(); err != nil {
			return "", err
		} else if active {
			failures++
			return "", os.ErrPermission
		}
		return originalQuery(pid)
	}
	err := Stop()
	if !errors.Is(err, ErrRuntimeStatusUncertain) || failures != 3 || proc.terminated || proc.killed {
		t.Fatalf("err=%v, identity failures=%d, terminate=%v, kill=%v", err, failures, proc.terminated, proc.killed)
	}
	if intent, ok, err := ObserveStopIntent(); err != nil || !ok || intent.Status != StopIntentActive {
		t.Fatalf("exhaustion lost active transaction: %+v %v %v", intent, ok, err)
	}
}

func TestFailedPublicationPreservesPreviousStateAndPolicy(t *testing.T) {
	for _, reason := range []string{"active stop", "new generation", "state persistence", "PID persistence"} {
		t.Run(reason, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
			policyPath, err := config.DaemonSecurityPolicyPath()
			if err != nil {
				t.Fatal(err)
			}
			old := []byte("previous bytes\n")
			files := []string{policyPath, StatePath(), PIDPath()}
			for _, path := range files {
				if err := os.WriteFile(path, old, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			intent, err := BeginExplicitStopTransaction()
			if err != nil {
				t.Fatal(err)
			}
			var observed *StopIntent
			brokenPath := ""
			if reason != "active stop" {
				if err := CompleteExplicitStopTransaction(intent.Token); err != nil {
					t.Fatal(err)
				}
				complete, _, err := ObserveStopIntent()
				if err != nil {
					t.Fatal(err)
				}
				observed = &complete
				switch reason {
				case "new generation":
					if _, err := BeginExplicitStopTransaction(); err != nil {
						t.Fatal(err)
					}
				case "state persistence":
					brokenPath = StatePath()
				case "PID persistence":
					brokenPath = PIDPath()
				}
				if brokenPath != "" {
					if err := os.Remove(brokenPath); err != nil {
						t.Fatal(err)
					}
					if err := os.Mkdir(brokenPath, 0o700); err != nil {
						t.Fatal(err)
					}
				}
			}
			marker, err := os.ReadFile(StopIntentPath())
			if err != nil {
				t.Fatal(err)
			}
			err = PublishDaemonStart(&DaemonState{PID: os.Getpid()}, config.DaemonSecurityPolicy{TrustedActionPolicy: "off"}, false, observed)
			if err == nil {
				t.Fatal("expected rejected or failed publication")
			}
			if reason == "active stop" && !errors.Is(err, ErrStopInProgress) {
				t.Fatal(err)
			}
			for _, path := range files {
				if path == brokenPath {
					continue
				}
				data, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(old, data) {
					t.Fatalf("%s changed: %q, %v", filepath.Base(path), data, err)
				}
			}
			data, err := os.ReadFile(StopIntentPath())
			if err != nil || !bytes.Equal(marker, data) {
				t.Fatalf("stop marker changed: %s, %v", data, err)
			}
		})
	}
}

func TestInterruptedStopCommandCanBeResumed(t *testing.T) {
	if os.Getenv("POCKETCTL_TEST_STOP_OWNER_HELPER") == "1" {
		lock, err := stopCommandLocker.Acquire(StopIntentPath() + ".owner.lock")
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Close()
		if _, err := beginExplicitStopTransaction(true); err != nil {
			t.Fatal(err)
		}
		fmt.Println("ready")
		time.Sleep(30 * time.Second)
		return
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestInterruptedStopCommandCanBeResumed$")
	cmd.Env = append(os.Environ(), "POCKETCTL_TEST_STOP_OWNER_HELPER=1")
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	defer func() { _ = cmd.Process.Kill(); <-done }()
	scan := bufio.NewScanner(out)
	if !scan.Scan() || scan.Text() != "ready" {
		t.Fatalf("stop helper failed: %q, %v", scan.Text(), scan.Err())
	}
	prior, _, err := ObserveStopIntent()
	if err != nil || !prior.CommandLocked {
		t.Fatalf("running stop: %+v, %v", prior, err)
	}
	if err := Stop(); !errors.Is(err, ErrStopInProgress) {
		t.Fatalf("entered live transaction: %v", err)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-done
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	after, _, err := ObserveStopIntent()
	if err != nil || after.Status != StopIntentComplete || after.Token != prior.Token {
		t.Fatalf("recovered intent: %+v, %v", after, err)
	}
}

func TestLegacyStopCandidates(t *testing.T) {
	for _, tt := range []struct {
		args []string
		want bool
	}{
		{[]string{"pocketctl", "daemon", "stop"}, true},
		{[]string{"pocketctl", "daemon", "update"}, true},
		{[]string{"pocketctl", "daemon", "service", "install"}, true},
		{[]string{"pocketctl", "uninstall"}, true},
		{[]string{"pocketctl", "daemon", "start", "--foreground"}, false},
		{[]string{"pocketctl", "daemon", "status"}, false},
		{[]string{"another-tool", "daemon", "stop"}, false},
	} {
		p := platform.ProcessSnapshot{Args: tt.args, Executable: filepath.Join("/bin", tt.args[0])}
		if got := couldBeLegacyStop(p); got != tt.want {
			t.Errorf("%q: %t", tt.args, got)
		}
	}
}

func TestLegacyStopRecoveryChecksTheActualRuntime(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows uses a per-user kernel mutex")
	}
	home, otherHome := t.TempDir(), t.TempDir()
	run, otherRun := t.TempDir(), t.TempDir()
	for _, dir := range []string{home, otherHome} {
		if err := os.Mkdir(filepath.Join(dir, ".pocketctl"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", otherHome)
	t.Setenv("POCKETCTL_RUNTIME_DIR", otherRun)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "daemon", "stop")
	cmd.Args[0] = "pocketctl"
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stdin.Close(); _ = cmd.Wait() }()
	if line, _ := bufio.NewReader(out).ReadString('\n'); line != "ready\n" {
		t.Fatalf("legacy process failed to start: %q", line)
	}
	t.Setenv("HOME", home)
	t.Setenv("POCKETCTL_RUNTIME_DIR", run)
	if err := checkLegacyStopCommand(); err != nil {
		seenHome, seenRun := platform.ProcessRuntimePaths(cmd.Process.Pid)
		t.Fatalf("unrelated runtime blocked recovery: helper PID %d, matching home=%t, matching runtime=%t: %v", cmd.Process.Pid, seenHome == otherHome, seenRun == otherRun, err)
	}
	t.Setenv("POCKETCTL_RUNTIME_DIR", otherRun)
	if err := checkLegacyStopCommand(); !errors.Is(err, ErrStopInProgress) {
		t.Fatalf("missed live legacy command sharing a runtime: %v", err)
	}
	t.Setenv("POCKETCTL_RUNTIME_DIR", run)
	t.Setenv("HOME", otherHome)
	if err := checkLegacyStopCommand(); !errors.Is(err, ErrStopInProgress) {
		t.Fatalf("missed live legacy command sharing a stop marker: %v", err)
	}
}

func TestStopForUpdateWhenVerifiedOwnerAlreadyExited(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
	if err := StopForUpdate(); err != nil {
		t.Fatalf("lost former owner: %v", err)
	}
	completed, exists, err := ObserveStopIntent()
	if err != nil || !exists || completed.Status != StopIntentComplete {
		t.Fatalf("did not complete update shutdown: %+v, %v", completed, err)
	}
	if err := StopForUpdate(); err == nil {
		t.Fatal("update superseded an explicit stop")
	}
	if after, _, _ := ObserveStopIntent(); after.Token != completed.Token {
		t.Fatal("replaced completed generation")
	}
}
