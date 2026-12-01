//go:build darwin

package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestUpdatedLaunchAgentPlistPreservesSettings(t *testing.T) {
	args := []string{"daemon", "start", "--foreground", "--allowed-cwd-root", "/workspace with spaces", "--trusted-action-policy", "observe"}
	previous := []byte(renderPlist(Config{ExePath: "/old/pocketctl", Args: args, LogPath: "/a/boot.log", PathEnv: "/custom/bin:/bin"}))
	updated, err := updatedLaunchAgentPlist(previous, Label, "/current/pocketctl")
	if err != nil {
		t.Fatal(err)
	}
	normalize := func(data []byte) string {
		cmd := exec.Command("/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-")
		cmd.Stdin = bytes.NewReader(data)
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		var job map[string]any
		if err := json.Unmarshal(out, &job); err != nil {
			t.Fatal(err)
		}
		normalized, err := json.Marshal(job)
		if err != nil {
			t.Fatal(err)
		}
		return string(normalized)
	}
	if want := strings.Replace(normalize(previous), "/old/pocketctl", "/current/pocketctl", 1); normalize(updated) != want {
		t.Fatalf("LaunchAgent config changed beyond the executable: %s", updated)
	}
	if _, err := updatedLaunchAgentPlist(previous, "different.label", "/current/pocketctl"); err == nil {
		t.Fatal("accepted unrelated launch job")
	}
}

func TestLaunchAgentUpgradeOnMac(t *testing.T) {
	// Uses a uniquely named real job in the user's GUI launchd domain, two
	// disposable binaries and a private HOME. Run explicitly on a Mac.
	if os.Getenv("POCKETCTL_TEST_LAUNCHD_UPGRADE") != "1" {
		t.Skip("requires an interactive macOS launchd domain")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "home")
	run := filepath.Join(home, ".pocketctl", "run")
	allowed := filepath.Join(home, "project")
	for _, dir := range []string{run, allowed} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	build := func(tag string) string {
		path := filepath.Join(root, tag, "pocketctl")
		cmd := exec.Command("go", "build", "-ldflags", "-X main.version="+tag, "-o", path, "../../cmd/pocketctl")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build %s: %v: %s", tag, err, out)
		}
		return path
	}
	oldBin, newBin := build("test-pinned"), build("test-upgraded")
	domain := fmt.Sprintf("gui/%d", os.Getuid())
	label := "me.pocketctl.test.upgrade." + strconv.Itoa(os.Getpid())
	target := domain + "/" + label
	path := filepath.Join(root, label+".plist")
	args := []string{"daemon", "start", "--foreground", "--no-agent-auto-enable", "--relay", "ws://127.0.0.1:1/ws", "--allowed-cwd-root", allowed, "--trusted-action-policy", "observe"}
	body := strings.Replace(renderPlist(Config{ExePath: oldBin, Args: args, LogPath: filepath.Join(root, "boot.log"), PathEnv: "/usr/bin:/bin"}), "<string>"+Label+"</string>", "<string>"+label+"</string>", 1)
	env := "<key>HOME</key><string>" + xmlEscape(home) + "</string><key>POCKETCTL_RUNTIME_DIR</key><string>" + xmlEscape(run) + "</string><key>POCKETCTL_TOKEN</key><string>local-test-only</string>"
	body = strings.Replace(body, "<key>PATH</key>", env+"<key>PATH</key>", 1)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runUpdateLaunchctl("bootstrap", domain, path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := runUpdateLaunchctl("bootout", target); err != nil {
			t.Error(err)
		}
	})
	waitOwner := func(version string) int {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for ctx.Err() == nil {
			out, err := launchctlPrintCommand(ctx, target)
			info := parseLaunchctlPrint(string(out))
			raw, _ := os.ReadFile(filepath.Join(home, ".pocketctl", "daemon.state"))
			var state struct {
				PID     int
				Version string
			}
			if err == nil && info.Running && json.Unmarshal(raw, &state) == nil && state.Version == version && info.PID == state.PID {
				return state.PID
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("launchd did not own a %s daemon", version)
		return 0
	}
	previousPID := waitOwner("test-pinned")
	policyPath := filepath.Join(home, ".pocketctl", "daemon-security-policy.json")
	previous, err := os.ReadFile(policyPath)
	if err != nil || !bytes.Contains(previous, []byte(allowed)) {
		t.Fatalf("initial policy: %s, %v", previous, err)
	}
	restart, err := prepareLaunchAgentUpdate(path, domain, label, previousPID, newBin)
	if err != nil || restart == nil {
		t.Fatalf("prepare restart: %v", err)
	}
	cmd := exec.Command(newBin, "daemon", "stop")
	cmd.Env = []string{"HOME=" + home, "POCKETCTL_RUNTIME_DIR=" + run, "PATH=/usr/bin:/bin"}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("stop: %v: %s", err, out)
	}
	if err := restart(); err != nil {
		t.Fatal(err)
	}
	currentPID := waitOwner("test-upgraded")
	current, err := os.ReadFile(policyPath)
	if currentPID == previousPID || err != nil || !bytes.Equal(previous, current) {
		t.Fatalf("upgraded PID %d, policy %s, err %v", currentPID, current, err)
	}
	t.Logf("launchd owned old PID %d and upgraded PID %d; security policy preserved", previousPID, currentPID)
	// A subsequent in-place update uses the existing launchd job (kickstart).
	restart, err = prepareLaunchAgentUpdate(path, domain, label, currentPID, newBin)
	if err != nil || restart == nil {
		t.Fatalf("prepare in-place update: %v", err)
	}
	stopAgain := exec.Command(newBin, "daemon", "stop")
	stopAgain.Env = cmd.Env
	if out, err := stopAgain.CombinedOutput(); err != nil {
		t.Fatalf("in-place stop: %v: %s", err, out)
	}
	if err := restart(); err != nil {
		t.Fatal(err)
	}
	if pid := waitOwner("test-upgraded"); pid == currentPID {
		t.Fatal("in-place upgrade retained stopped PID")
	}
	current, err = os.ReadFile(policyPath)
	if err != nil || !bytes.Equal(previous, current) {
		t.Fatalf("in-place policy: %s, %v", current, err)
	}
}
