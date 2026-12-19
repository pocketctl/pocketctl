//go:build darwin || linux

package transaction

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestPolicyWatchResumesWaitingTaskWithoutExtendingDeadline(t *testing.T) {
	base, r := fixture(t)
	r.Phase, r.Detail, r.Elevated = "awaiting_authorization", "local_sudo_required", true
	now := time.Now()
	r.Deadline = now.Add(24 * time.Hour)
	deadline := r.Deadline
	w := policyWatch{path: filepath.Join(base, "marker")}
	if r.retryAuthorization(now, &w) {
		t.Fatal("sudo attempted without a marker")
	}
	install := func() {
		t.Helper()
		if err := os.WriteFile(w.path+".new", []byte(r.Executable+"\n"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(w.path+".new", w.path); err != nil {
			t.Fatal(err)
		}
	}
	install()
	if !r.retryAuthorization(now, &w) || r.retryAuthorization(now.Add(time.Second), &w) {
		t.Fatal("new authorization was missed or sudo was retried too soon")
	}
	if !r.retryAuthorization(now.Add(5*time.Minute), &w) {
		t.Fatal("did not retry after a sudoers-only change")
	}
	install()
	if !r.retryAuthorization(now.Add(6*time.Minute), &w) {
		t.Fatal("replacement record did not trigger a fresh attempt")
	}
	if r.Deadline != deadline || r.Phase != "awaiting_authorization" {
		t.Fatal("retry changed the original task")
	}
	dir := brokerDir(r.Executable, r.ID)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	p := permit{ID: r.ID, Tag: r.Target, UID: r.UID, Old: r.OldSHA, New: r.NewSHA, State: "enrolled", Deadline: now.Add(20 * time.Minute)}
	for _, state := range []string{"enrolled", "armed"} {
		p.State = state
		if err := p.save(dir); err != nil {
			t.Fatal(err)
		}
		install()
		if r.retryAuthorization(now.Add(7*time.Minute), &w) {
			t.Fatal("already enrolled")
		}
		if err := r.stepWith(base, now.Add(7*time.Minute), serviceOps{}); err != nil {
			t.Fatal(err)
		}
		if state == "enrolled" && r.Phase != "awaiting_authorization" {
			t.Fatal("switched before recovery was armed")
		}
	}
	if r.Phase != "switching" || r.Detail != "waiting_for_idle_host" {
		t.Fatalf("task did not resume through admission: %s %s", r.Phase, r.Detail)
	}
}

func TestPolicyWatchSkipsExpiredAndUnprotectedTasks(t *testing.T) {
	base, r := fixture(t)
	now := time.Now()
	w := policyWatch{path: filepath.Join(base, "marker")}
	if err := os.WriteFile(w.path, nil, 0644); err != nil {
		t.Fatal(err)
	}
	r.Phase = "awaiting_authorization"
	if r.retryAuthorization(now, &w) {
		t.Fatal("direct install tried sudo")
	}
	r.Elevated = true
	if r.retryAuthorization(r.Deadline.Add(time.Second), &w) {
		t.Fatal("expired task retried")
	}
	if err := r.stepWith(base, r.Deadline.Add(time.Second), serviceOps{}); err != nil || r.Phase != "failed" || r.Detail != "authorization_expired" {
		t.Fatal("expiration did not terminate the original task", r.Phase, r.Detail, err)
	}
}

func TestPolicyProbeAndEnrollmentRequireFixedCommand(t *testing.T) {
	const path = "/usr/local/bin/pocketctl"
	cmd := enrollmentCommand(context.Background(), path)
	if !slices.Equal(cmd.Args, []string{"/usr/bin/sudo", "-n", "-k", "--", path, "daemon", "update-transaction", "install-enroll"}) {
		t.Fatal(cmd.Args)
	}
	t.Setenv("SUDO_UID", "")
	for _, args := range [][]string{{"install-policy", "enable"}, {"install-policy", "enable", "1"}, {"install-policy", "disable"}, {"install-policy", "invalid"}, {"install-enroll", "enable"}} {
		if err := Command(args, "v1.0.0"); err == nil {
			t.Fatal("unexpected privileged access", args)
		}
	}
}

func TestPolicyFileConflictAndExactInclude(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rule")
	if err := os.WriteFile(path, []byte("manual"), 0440); err != nil {
		t.Fatal(err)
	}
	if _, err := matchingFile(path, "managed"); err == nil {
		t.Fatal("accepted manual rule")
	}
	link := path + "-link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := matchingFile(link, "manual"); err == nil {
		t.Fatal("accepted symlink")
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	if !includesRule(real+": parsed OK", path) || includesRule(path+"-other: parsed OK", path) {
		t.Fatal("visudo report must contain the exact included path")
	}
}
