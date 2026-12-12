//go:build darwin || linux

package session

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Both releases are read-only fixtures. The instrumented npm swaps only this
// test's private prefix when the official TUI actually runs its updater.
func TestInstalledCodexNPMUpdateFromPinnedTUI(t *testing.T) {
	wrapper, newBinary := os.Getenv("POCKETCTL_TEST_NPM_CODEX_JS"), os.Getenv("POCKETCTL_TEST_NPM_NEXT")
	if wrapper == "" || newBinary == "" {
		t.Skip("supply npm codex.js and the next native release")
	}
	original, ok := readCodexNpmPackage(filepath.Dir(filepath.Dir(wrapper)))
	if !ok {
		t.Fatal("missing original npm package")
	}
	base, err := os.MkdirTemp("/tmp", "pc-npm-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	base, err = filepath.EvalSymlinks(base)
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "home")
	prefix := filepath.Join(base, "prefix", "lib", "node_modules", "@openai", "codex")
	for _, pair := range os.Environ() {
		key, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(key, "POCKETCTL_") || strings.HasPrefix(key, "CODEX_") || strings.HasPrefix(key, "OPENAI_") {
			t.Setenv(key, "")
		}
	}
	t.Setenv("HOME", base)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", filepath.Join(base, "rt"))
	t.Setenv("TERM", "xterm-256color")
	t.Setenv("CI", "")
	if err := os.MkdirAll(home, 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, newBinary, "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	fields := strings.Fields(string(out))
	next := fields[len(fields)-1]
	if next == original.Version || !exactCodexVersion.MatchString(next) {
		t.Fatalf("fixture versions %s => %s", original.Version, next)
	}
	_, triple := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	script, err := os.ReadFile(wrapper)
	if err != nil {
		t.Fatal(err)
	}
	makePrefix := func(root, bin, version string) {
		t.Helper()
		for _, d := range []string{"bin", "vendor"} {
			if err := os.MkdirAll(filepath.Join(root, d), 0700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(root, "bin", "codex.js"), script, 0700); err != nil {
			t.Fatal(err)
		}
		meta, _ := json.Marshal(map[string]string{"name": "@openai/codex", "version": version, "type": "module"})
		if err := os.WriteFile(filepath.Join(root, "package.json"), meta, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Dir(filepath.Dir(bin)), filepath.Join(root, "vendor", triple)); err != nil {
			t.Fatal(err)
		}
	}
	native := codexNpmNativePath(wrapper, original.Version)
	if native == "" {
		t.Fatal("missing native package")
	}
	makePrefix(prefix, native, original.Version)
	makePrefix(prefix+".next", newBinary, next)
	t.Setenv("POCKETCTL_FIXTURE_PREFIX", prefix)
	t.Setenv("POCKETCTL_FIXTURE_RECEIPT", filepath.Join(base, "npm.receipt"))
	bindir := filepath.Join(base, "tools")
	if err := os.Mkdir(bindir, 0700); err != nil {
		t.Fatal(err)
	}
	npm := "#!/bin/sh\nset -eu\n[ \"$CODEX_MANAGED_BY_NPM\" = 1 ]\n[ \"$CODEX_MANAGED_PACKAGE_ROOT\" = \"$POCKETCTL_FIXTURE_PREFIX\" ]\n[ \"$1\" = install ] && [ \"$2\" = -g ]\ncase \"$3\" in @openai/codex|@openai/codex@latest) ;; *) exit 41 ;; esac\nmv \"$POCKETCTL_FIXTURE_PREFIX\" \"$POCKETCTL_FIXTURE_PREFIX.old\"\nmv \"$POCKETCTL_FIXTURE_PREFIX.next\" \"$POCKETCTL_FIXTURE_PREFIX\"\nprintf '%s\\n' \"$*\" > \"$POCKETCTL_FIXTURE_RECEIPT\"\n"
	if err := os.WriteFile(filepath.Join(bindir, "npm"), []byte(npm), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bindir+string(os.PathListSeparator)+os.Getenv("PATH"))
	catalog, err := filepath.Abs("../../scripts/verification/codex-docker/models.json")
	if err != nil {
		t.Fatal(err)
	}
	settings := fmt.Sprintf("model_provider='fixture'\nmodel='fixture'\nmodel_catalog_json=%q\ncheck_for_update_on_startup=true\n[model_providers.fixture]\nname='Fixture'\nbase_url='http://127.0.0.1:1/v1'\nwire_api='responses'\nrequires_openai_auth=false\n[projects.%q]\ntrust_level='trusted'\n", catalog, base)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	metadata, _ := json.Marshal(map[string]any{"latest_version": next, "last_checked_at": time.Now().UTC().Format(time.RFC3339), "dismissed_version": nil})
	if err := os.WriteFile(filepath.Join(home, "version.json"), metadata, 0600); err != nil {
		t.Fatal(err)
	}
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = filepath.Join(prefix, "bin", "codex.js")
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1024))
	defer sm.ShutdownCodex()
	provider := sm.CodexRuntimeProvider()
	provider.probe = (agentcontrol.CodexProbe{Timeout: 20 * time.Second}).Probe
	server := agentcontrol.NewServer(config.AgentControlSocketPath(), map[string]agentcontrol.RuntimeProvider{"codex": provider})
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	runPTY := func(update bool, expected string) {
		t.Helper()
		cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCodexTUILauncherChild$")
		cmd.Dir = base
		cmd.Env = append(os.Environ(), "POCKETCTL_TEST_TUI_LAUNCHER_HOME="+base, "POCKETCTL_TEST_TUI_RUNTIME="+os.Getenv("POCKETCTL_CODEX_RUNTIME_DIR"))
		tty, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: 40, Cols: 140})
		if err != nil {
			t.Fatal(err)
		}
		defer tty.Close()
		defer func() {
			if cmd.ProcessState == nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				_ = cmd.Wait()
			}
		}()
		chunks := make(chan string, 64)
		go func() {
			defer close(chunks)
			b := make([]byte, 4096)
			for {
				n, e := tty.Read(b)
				if n > 0 {
					select {
					case chunks <- string(b[:n]):
					case <-ctx.Done():
						return
					}
				}
				if e != nil {
					return
				}
			}
		}()
		var view string
		seen := false
		tick := time.NewTicker(400 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case chunk, ok := <-chunks:
				if !ok {
					err := cmd.Wait()
					if !seen || (update && err != nil) {
						t.Fatalf("TUI %s closed: %v screen=%q", expected, err, view)
					}
					return
				}
				view += chunk
				if len(view) > 9000 {
					view = view[len(view)-9000:]
				}
				if strings.Contains(chunk, "\x1b[6n") {
					_, _ = tty.WriteString("\x1b[1;1R")
				}
				if update && strings.Contains(view, "Update now") || !update && strings.Contains(view, expected) {
					seen = true
				}
			case <-tick.C:
				// Codex discards pending input after drawing a modal. Keep
				// reading terminal queries and confirm after the draw completes.
				if seen {
					if update {
						if _, err := os.Stat(filepath.Join(base, "npm.receipt")); os.IsNotExist(err) {
							_, _ = tty.WriteString("\r")
						}
					} else {
						_, _ = tty.WriteString("\x03")
					}
				}
			case <-ctx.Done():
				t.Fatalf("TUI %s timeout, screen=%q", expected, view)
			}
		}
	}
	runPTY(true, original.Version)
	receipt, err := os.ReadFile(filepath.Join(base, "npm.receipt"))
	if err != nil {
		t.Fatalf("no updater receipt: %v", err)
	}
	first, _ := provider.coordinator.status()
	if first.Version != original.Version {
		t.Fatalf("first runtime version %s", first.Version)
	}
	runPTY(false, next)
	after, ok := provider.coordinator.status()
	if !ok || after.Generation == first.Generation || after.Version != next {
		t.Fatalf("post-update runtime: %+v", after)
	}
	id, err := readReleaseRef(pinnedTerminalDir(provider.coordinator.codexHomeID, after.Generation))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := agentcontrol.VerifyCodexRelease(ctx, (terminalRelease{Digest: id}).binary(), next); err != nil {
		t.Fatal(err)
	}
	t.Logf("real TUI %s invoked npm %s in private prefix; same launcher opened %s TUI, generation %d -> %d", first.Version, strings.TrimSpace(string(receipt)), next, first.Generation, after.Generation)
}
