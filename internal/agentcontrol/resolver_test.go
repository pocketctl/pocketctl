package agentcontrol

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestResolveOpenCodeUsesStoredRealBinary(t *testing.T) {
	stored := testExecutable(t, "stored-opencode")
	resolver := BinaryResolver{
		Timeout: time.Second,
		ResolveAgent: func(string, ...string) (string, bool, bool) {
			t.Fatal("fallback discovery should not run")
			return "", false, false
		},
		RunVersion: func(_ context.Context, path string) (string, error) {
			if !sameFile(path, stored) {
				t.Fatalf("version path=%q want %q", path, stored)
			}
			return "opencode 1.17.11", nil
		},
	}
	got, version, err := resolver.ResolveOpenCode(AgentConfig{RealBinary: stored})
	if err != nil {
		t.Fatal(err)
	}
	if !sameFile(got, stored) || version != "1.17.11" {
		t.Fatalf("got path=%q version=%q", got, version)
	}
}

func TestSupportsManagedOpenCodeVersion(t *testing.T) {
	tests := map[string]bool{
		"1.17.10":        false,
		"1.17.11":        true,
		"1.17.11-beta.1": true,
		"1.18.0":         true,
		"2.0.0":          true,
		"1.9.99":         false,
		"invalid":        false,
	}
	for version, want := range tests {
		if got := SupportsManagedOpenCodeVersion(version); got != want {
			t.Fatalf("version %q supported=%v, want %v", version, got, want)
		}
	}
}

func TestSupportsManagedCodexVersion(t *testing.T) {
	tests := map[string]bool{
		"0.143.9":          false,
		"0.144.0":          false,
		"0.144.1":          true,
		"0.144.1-beta.1":   true,
		"0.144.1+homebrew": true,
		"0.145.0":          true,
		"1.0.0":            true,
		"invalid":          false,
	}
	for version, want := range tests {
		if got := SupportsManagedCodexVersion(version); got != want {
			t.Fatalf("version %q supported=%v, want %v", version, got, want)
		}
	}
}

func TestResolveCodexUsesStoredRealBinaryAndExcludesShim(t *testing.T) {
	stored := testExecutable(t, "stored-codex")
	shim := testExecutable(t, "codex-shim")
	resolver := BinaryResolver{
		Timeout: time.Second,
		ResolveAgent: func(string, ...string) (string, bool, bool) {
			t.Fatal("fallback discovery should not run")
			return "", false, false
		},
		RunVersion: func(_ context.Context, path string) (string, error) {
			if !sameFile(path, stored) {
				t.Fatalf("version path=%q want %q", path, stored)
			}
			return "codex-cli 0.144.1", nil
		},
	}
	got, version, err := resolver.ResolveCodex(AgentConfig{RealBinary: stored, ShimPath: shim})
	if err != nil {
		t.Fatal(err)
	}
	if !sameFile(got, stored) || version != "0.144.1" {
		t.Fatalf("got path=%q version=%q", got, version)
	}
}

func TestResolveOpenCodeDeletedStoredPathFallsBackExcludingShim(t *testing.T) {
	real := testExecutable(t, "real-opencode")
	shim := testExecutable(t, "pocketctl-shim")
	var exclusions []string
	resolver := BinaryResolver{
		Timeout: time.Second,
		ResolveAgent: func(name string, excluded ...string) (string, bool, bool) {
			if name != AgentOpenCode {
				t.Fatalf("name=%q", name)
			}
			exclusions = append([]string(nil), excluded...)
			return real, true, true
		},
		RunVersion: func(context.Context, string) (string, error) { return "1.17.11", nil },
	}
	got, _, err := resolver.ResolveOpenCode(AgentConfig{RealBinary: filepath.Join(t.TempDir(), "missing"), ShimPath: shim})
	if err != nil {
		t.Fatal(err)
	}
	if !sameFile(got, real) || !containsSamePath(exclusions, shim) {
		t.Fatalf("got=%q exclusions=%v", got, exclusions)
	}
}

func TestResolveOpenCodeRejectsShimAndUnexecutableBinary(t *testing.T) {
	shim := testExecutable(t, "shim")
	resolver := BinaryResolver{
		Timeout: time.Second,
		ResolveAgent: func(string, ...string) (string, bool, bool) {
			return shim, true, true
		},
		RunVersion: func(context.Context, string) (string, error) { return "1.17.11", nil },
	}
	if _, _, err := resolver.ResolveOpenCode(AgentConfig{ShimPath: shim}); !errors.Is(err, ErrOpenCodeNotFound) {
		t.Fatalf("shim error=%v, want ErrOpenCodeNotFound", err)
	}

	if runtime.GOOS == "windows" {
		return
	}
	notExecutable := filepath.Join(t.TempDir(), "opencode")
	if err := os.WriteFile(notExecutable, []byte("binary"), 0o644); err != nil {
		t.Fatal(err)
	}
	resolver.ResolveAgent = func(string, ...string) (string, bool, bool) { return notExecutable, true, true }
	if _, _, err := resolver.ResolveOpenCode(AgentConfig{}); !errors.Is(err, ErrOpenCodeNotExecutable) {
		t.Fatalf("unexecutable error=%v, want ErrOpenCodeNotExecutable", err)
	}
}

func TestResolveOpenCodeVersionTimeout(t *testing.T) {
	bin := testExecutable(t, "slow-opencode")
	resolver := BinaryResolver{
		Timeout: 20 * time.Millisecond,
		ResolveAgent: func(string, ...string) (string, bool, bool) {
			return bin, true, true
		},
		RunVersion: func(ctx context.Context, _ string) (string, error) {
			<-ctx.Done()
			return "", ctx.Err()
		},
	}
	start := time.Now()
	_, _, err := resolver.ResolveOpenCode(AgentConfig{})
	if !errors.Is(err, ErrOpenCodeVersionTimeout) {
		t.Fatalf("error=%v, want timeout", err)
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("timeout took %v", elapsed)
	}
}

func testExecutable(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func validatedTestExecutable(t *testing.T, name string) string {
	t.Helper()
	path := testExecutable(t, name)
	validated, ok := validatedRealAgentPath(path)
	if !ok {
		t.Fatalf("test executable %q did not pass real-agent validation", path)
	}
	return validated
}

// launcherResolutionFixture reproduces the historical incident layout: a
// temporary HOME with no launcher config while PATH still exposes a
// PocketCtl-owned shim from a different (simulated real) HOME plus a genuine
// candidate behind it. Nothing here executes user-installed agents.
type launcherResolutionFixture struct {
	dir            string
	tempHome       string
	realHome       string
	shimDir        string
	realDir        string
	shim           string
	real           string
	shimExecMarker string
}

func newLauncherResolutionFixture(t *testing.T, cliName, versionOutput string) *launcherResolutionFixture {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Unix PATH/marker fixture")
	}
	f := &launcherResolutionFixture{
		dir:      t.TempDir(),
		tempHome: "",
	}
	f.tempHome = filepath.Join(f.dir, "temp-home")
	f.realHome = filepath.Join(f.dir, "real-home")
	f.shimDir = filepath.Join(f.realHome, ".pocketctl", "bin")
	f.realDir = filepath.Join(f.realHome, ".local", "bin")
	for _, d := range []string{f.tempHome, f.shimDir, f.realDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	f.shimExecMarker = filepath.Join(f.dir, "shim-executed")

	f.shim = filepath.Join(f.shimDir, cliName)
	shimBody := "#!/bin/sh\n" + launcherMarkerV2Unix + "\ntouch " + f.shimExecMarker + "\nexit 0\n"
	if err := os.WriteFile(f.shim, []byte(shimBody), 0o755); err != nil {
		t.Fatal(err)
	}

	f.real = filepath.Join(f.realDir, cliName)
	realBody := "#!/bin/sh\nprintf '%s\\n' " + testShellQuote(versionOutput) + "\n"
	if err := os.WriteFile(f.real, []byte(realBody), 0o755); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *launcherResolutionFixture) isolate(t *testing.T, pathDirs ...string) {
	t.Helper()
	t.Setenv("HOME", f.tempHome)
	pathEnv := ""
	for _, dir := range pathDirs {
		if pathEnv != "" {
			pathEnv += string(os.PathListSeparator)
		}
		pathEnv += dir
	}
	t.Setenv("PATH", pathEnv)
	t.Setenv("POCKETCTL_AGENT_REAL_BINARY", "")
	t.Setenv("POCKETCTL_AGENT_LAUNCH_DEPTH", "")
}

func (f *launcherResolutionFixture) assertShimNeverExecuted(t *testing.T) {
	t.Helper()
	if _, err := os.Lstat(f.shimExecMarker); !os.IsNotExist(err) {
		t.Fatalf("PocketCtl-owned shim was executed during resolution: %v", err)
	}
}

func containsSamePath(paths []string, want string) bool {
	for _, path := range paths {
		if sameFile(path, want) {
			return true
		}
	}
	return false
}

func sameFile(left, right string) bool {
	leftInfo, leftErr := os.Stat(left)
	rightInfo, rightErr := os.Stat(right)
	return leftErr == nil && rightErr == nil && os.SameFile(leftInfo, rightInfo)
}

func TestResolveCodexFollowsStandaloneCurrentForStoredReleasePath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix symlink layout")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	codexHome := filepath.Join(home, ".codex")

	oldRelease := writeStandaloneRelease(t, codexHome, "0.155.1-aarch64-apple-darwin")
	newRelease := writeStandaloneRelease(t, codexHome, "0.159.2-aarch64-apple-darwin")
	pointStandaloneCurrent(t, codexHome, "0.159.2-aarch64-apple-darwin")

	resolver := BinaryResolver{
		Timeout: time.Second,
		ResolveAgent: func(string, ...string) (string, bool, bool) {
			t.Fatal("fallback discovery should not run")
			return "", false, false
		},
		RunVersion: func(_ context.Context, path string) (string, error) {
			if !sameFile(path, newRelease) {
				t.Fatalf("version path=%q want current target %q", path, newRelease)
			}
			return "codex-cli 0.159.2", nil
		},
	}
	got, version, err := resolver.ResolveCodex(AgentConfig{RealBinary: oldRelease})
	if err != nil {
		t.Fatal(err)
	}
	if !sameFile(got, newRelease) || version != "0.159.2" {
		t.Fatalf("got path=%q version=%q, want current target %q version 0.159.2", got, version, newRelease)
	}
}

func TestCopiedCodexReleaseRetriesColdProbeOnlyOnTimeout(t *testing.T) {
	path := testExecutable(t, "codex-copy")
	calls := 0
	r := NewBinaryResolver()
	r.Timeout = 20 * time.Millisecond
	r.RunVersion = func(ctx context.Context, candidate string) (string, error) {
		calls++
		if calls == 1 {
			<-ctx.Done()
			return "", ctx.Err()
		}
		return "codex-cli 0.174.0", nil
	}
	if _, err := r.verifyCodexRelease(context.Background(), path, "0.174.0"); err != nil || calls != 2 {
		t.Fatalf("cold verification: calls=%d err=%v", calls, err)
	}
	if _, err := r.verifyCodexRelease(context.Background(), path, "0.177.0"); err == nil || calls != 3 {
		t.Fatalf("mismatch: calls=%d err=%v", calls, err)
	}
}

func TestVerifyCodexReleasePreservesPrereleaseIdentity(t *testing.T) {
	path := testExecutable(t, "codex-alpha")
	r := NewBinaryResolver()
	r.RunVersion = func(context.Context, string) (string, error) { return "codex-cli 0.177.0-alpha.1+build.3", nil }
	for _, other := range []string{"0.177.0", "0.177.0-alpha.2", "0.177.0-alpha.1+build.4"} {
		if _, err := r.verifyCodexRelease(context.Background(), path, other); err == nil {
			t.Fatalf("accepted %s", other)
		}
	}
	if _, err := r.verifyCodexRelease(context.Background(), path, "0.177.0-alpha.1+build.3"); err != nil {
		t.Fatal(err)
	}
}

func TestSlowConfiguredCodexCannotSelectDifferentInstallation(t *testing.T) {
	path := testExecutable(t, "selected-codex")
	r := NewBinaryResolver()
	r.Timeout = 10 * time.Millisecond
	r.RunVersion = func(ctx context.Context, path string) (string, error) { <-ctx.Done(); return "", ctx.Err() }
	r.ResolveAgent = func(string, ...string) (string, bool, bool) {
		t.Fatal("discovering another Codex after a cold timeout")
		return "", false, false
	}
	if _, _, err := r.ResolveCodex(AgentConfig{RealBinary: path}); !errors.Is(err, ErrCodexVersionTimeout) {
		t.Fatalf("version check: %v", err)
	}
}
