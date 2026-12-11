package agentcontrol

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestCodexLauncherAcquireScopesManagedRuntimeByCallingHome(t *testing.T) {
	binary := validatedTestExecutable(t, "managed-codex")
	callingHome := ""
	var acquired []map[string]any
	launcher := CodexLauncher{
		Acquire: func(_ context.Context, payload AcquirePayload) (AcquireResult, error) {
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			var wire map[string]any
			if err := json.Unmarshal(raw, &wire); err != nil {
				t.Fatal(err)
			}
			acquired = append(acquired, wire)
			return AcquireResult{Mode: string(LaunchManaged), RemoteURI: "unix:///tmp/codex.sock", RealBinary: binary}, nil
		},
		Execute: func(ExecSpec) error { return nil },
		Environ: func() []string {
			return []string{"HOME=/Users/tester", "CODEX_HOME=" + callingHome}
		},
	}

	for _, home := range []string{"/Users/tester/.codex-a", "/Users/tester/.codex-proxy"} {
		callingHome = home
		if err := launcher.Run(context.Background(), nil, "/repo"); err != nil {
			t.Fatal(err)
		}
	}

	first, firstOK := acquired[0]["codex_home_id"].(string)
	second, secondOK := acquired[1]["codex_home_id"].(string)
	if !firstOK || !secondOK || first == "" || second == "" || first == second {
		t.Fatalf("acquire payloads did not preserve distinct CODEX_HOME identities: %#v", acquired)
	}
}

func TestCodexLauncherNewSessionsForwardEachCallingDirectory(t *testing.T) {
	binary := validatedTestExecutable(t, "managed-codex")
	remote := "unix:///tmp/shared-codex.sock"
	var executed ExecSpec
	var acquired AcquirePayload
	launcher := CodexLauncher{
		Acquire: func(_ context.Context, payload AcquirePayload) (AcquireResult, error) {
			acquired = payload
			return AcquireResult{Mode: string(LaunchManaged), RemoteURI: remote, RealBinary: binary}, nil
		},
		Execute: func(spec ExecSpec) error { executed = spec; return nil },
	}
	for _, cwd := range []string{t.TempDir(), t.TempDir()} {
		if err := launcher.Run(context.Background(), nil, cwd); err != nil {
			t.Fatal(err)
		}
		want := []string{"--cd", cwd, "--remote", remote}
		if acquired.CWD != cwd || acquired.Intent != IntentNew || executed.Dir != cwd || !reflect.DeepEqual(executed.Args, want) {
			t.Fatalf("cwd=%s acquire=%+v exec=%+v", cwd, acquired, executed)
		}
	}
}

func TestCodexLauncherAppendsOfficialRemoteAndUsesCodexAcquire(t *testing.T) {
	repo := t.TempDir()
	daemonBinary := validatedTestExecutable(t, "daemon-codex")
	var payload AcquirePayload
	var executed ExecSpec
	launcher := CodexLauncher{
		Acquire: func(_ context.Context, got AcquirePayload) (AcquireResult, error) {
			payload = got
			return AcquireResult{
				Mode: string(LaunchManaged), RemoteURI: "unix:///tmp/pocketctl-codex.sock",
				RealBinary: daemonBinary, LeaseID: "lease-codex",
			}, nil
		},
		BindLease: func(context.Context, LeaseBindPayload) error { return nil },
		Release:   func(context.Context, ReleasePayload) error { return nil },
		Execute:   func(spec ExecSpec) error { executed = spec; return nil },
		Environ:   func() []string { return []string{"HOME=/tmp/home"} },
	}
	if err := launcher.Run(context.Background(), []string{"resume", "019f0001-0000-7000-8000-000000000001"}, repo); err != nil {
		t.Fatal(err)
	}
	if payload.Intent != IntentResume || payload.SessionID != "019f0001-0000-7000-8000-000000000001" || payload.CWD != repo {
		t.Fatalf("payload=%+v", payload)
	}
	want := []string{"resume", "019f0001-0000-7000-8000-000000000001", "--remote", "unix:///tmp/pocketctl-codex.sock"}
	if executed.Path != daemonBinary || !reflect.DeepEqual(executed.Args, want) {
		t.Fatalf("exec=%+v want args=%v", executed, want)
	}
	if !reflect.DeepEqual(executed.Env, []string{"HOME=/tmp/home"}) {
		t.Fatalf("unexpected environment mutation: %v", executed.Env)
	}
}

func TestCodexLauncherDaemonUnavailableFallsBackQuickly(t *testing.T) {
	var executed ExecSpec
	var stderr bytes.Buffer
	launcher := CodexLauncher{
		Acquire: func(ctx context.Context, _ AcquirePayload) (AcquireResult, error) {
			<-ctx.Done()
			return AcquireResult{}, ctx.Err()
		},
		ResolveBinary: func() (string, error) { return "/native/codex", nil },
		Execute:       func(spec ExecSpec) error { executed = spec; return nil },
		Environ:       func() []string { return []string{"HOME=/tmp/home"} },
		Stderr:        &stderr,
		Timeout:       50 * time.Millisecond,
	}
	start := time.Now()
	if err := launcher.Run(context.Background(), []string{"hello"}, "/repo"); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("fallback took %v", elapsed)
	}
	if !strings.Contains(stderr.String(), "acquire timed out") {
		t.Fatalf("misleading fallback: %s", stderr.String())
	}
	if executed.Path != "/native/codex" || !reflect.DeepEqual(executed.Args, []string{"hello"}) {
		t.Fatalf("exec=%+v", executed)
	}
}

func TestCodexLauncherNativeCommandNeverAcquires(t *testing.T) {
	called := false
	var executed ExecSpec
	launcher := CodexLauncher{
		Acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
			called = true
			return AcquireResult{}, nil
		},
		ResolveBinary: func() (string, error) { return "/native/codex", nil },
		Execute:       func(spec ExecSpec) error { executed = spec; return nil },
	}
	if err := launcher.Run(context.Background(), []string{"exec", "--json", "hello"}, "/repo"); err != nil {
		t.Fatal(err)
	}
	if called || !reflect.DeepEqual(executed.Args, []string{"exec", "--json", "hello"}) {
		t.Fatalf("called=%v exec=%+v", called, executed)
	}
}

func TestCodexLauncherStripsInheritedDesktopOriginFromCLIProcess(t *testing.T) {
	realBinary := validatedTestExecutable(t, "real-codex")
	tests := []struct {
		name    string
		args    []string
		acquire func(context.Context, AcquirePayload) (AcquireResult, error)
	}{
		{
			name: "managed",
			acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
				return AcquireResult{
					Mode: string(LaunchManaged), RemoteURI: "unix:///tmp/pocketctl-codex.sock",
					RealBinary: realBinary,
				}, nil
			},
		},
		{
			name: "daemon fallback",
			acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
				return AcquireResult{Mode: string(LaunchNative), RealBinary: realBinary, Reason: "disabled"}, nil
			},
		},
		{
			name: "native command",
			args: []string{"exec", "--json", "hello"},
			acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
				t.Fatal("native command must not acquire a managed session")
				return AcquireResult{}, nil
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var executed ExecSpec
			launcher := CodexLauncher{
				Acquire:       tt.acquire,
				ResolveBinary: func() (string, error) { return realBinary, nil },
				Execute:       func(spec ExecSpec) error { executed = spec; return nil },
				Environ: func() []string {
					return []string{
						"HOME=/tmp/home",
						"CODEX_INTERNAL_ORIGINATOR_OVERRIDE=Codex Desktop",
						"CODEX_INTERNAL_ORIGINATOR_OVERRIDE_SUFFIX=keep",
						"KEEP=yes",
					}
				},
			}

			if err := launcher.Run(context.Background(), tt.args, "/repo"); err != nil {
				t.Fatal(err)
			}
			want := []string{
				"HOME=/tmp/home",
				"CODEX_INTERNAL_ORIGINATOR_OVERRIDE_SUFFIX=keep",
				"KEEP=yes",
			}
			if !reflect.DeepEqual(executed.Env, want) {
				t.Fatalf("Codex CLI environment=%v, want %v", executed.Env, want)
			}
		})
	}
}

func TestCodexLauncherRejectsOwnedShimFromDaemonNativeResponse(t *testing.T) {
	ownedShim := filepath.Join(t.TempDir(), "codex")
	writeShimFixture(t, ownedShim, "#!/bin/sh\n"+launcherMarkerV3Unix+"\nexit 0\n")
	realBinary := testExecutable(t, "real-codex")
	resolved := false
	var executed ExecSpec
	launcher := CodexLauncher{
		Acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
			return AcquireResult{Mode: string(LaunchNative), RealBinary: ownedShim, Reason: "disabled"}, nil
		},
		ResolveBinary: func() (string, error) {
			resolved = true
			return realBinary, nil
		},
		Execute: func(spec ExecSpec) error { executed = spec; return nil },
		Environ: func() []string {
			return []string{launcherEnvDepth + "=1", launcherEnvRealBinary + "=" + realBinary, "KEEP=yes"}
		},
	}

	if err := launcher.Run(context.Background(), []string{"hello"}, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if !resolved || executed.Path != realBinary {
		t.Fatalf("resolved=%v exec path=%q, want validated fallback %q", resolved, executed.Path, realBinary)
	}
	if got := executed.Env; !reflect.DeepEqual(got, []string{"KEEP=yes"}) {
		t.Fatalf("internal launcher env leaked: %v", got)
	}
}

func TestCodexLauncherRejectsOwnedShimFromDaemonManagedResponse(t *testing.T) {
	ownedShim := filepath.Join(t.TempDir(), "codex")
	writeShimFixture(t, ownedShim, "#!/bin/sh\n"+launcherMarkerV3Unix+"\nexit 0\n")
	executed := false
	launcher := CodexLauncher{
		Acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
			return AcquireResult{Mode: string(LaunchManaged), RemoteURI: "unix:///tmp/codex.sock", RealBinary: ownedShim}, nil
		},
		Execute: func(ExecSpec) error { executed = true; return nil },
		Environ: os.Environ,
	}

	if err := launcher.Run(context.Background(), nil, t.TempDir()); err == nil {
		t.Fatal("managed daemon response pointing at an owned shim must fail closed")
	}
	if executed {
		t.Fatal("owned daemon shim was executed")
	}
}

func TestResolveLauncherCodexMapsStoredReleaseToCurrent(t *testing.T) {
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

	cfg := DefaultConfig()
	cfg.Codex = AgentConfig{
		State: StateEnabled, DecisionSource: SourceCommand,
		RealBinary: oldRelease, ShimPath: filepath.Join(home, ".pocketctl", "bin", "codex"),
	}
	if err := SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}

	got, err := resolveLauncherCodexWithResolver(NewBinaryResolver())
	if err != nil {
		t.Fatal(err)
	}
	if !sameFile(got, newRelease) {
		t.Fatalf("launcher binary=%q, want current target %q", got, newRelease)
	}
}

func TestCodexLauncherLostUpgradeResponseKeepsCallingHomeManaged(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	home := filepath.Join(root, ".codex")
	env := []string{"HOME=" + root, "CODEX_HOME=" + home}
	homeID, err := CodexHomeIDFromEnvironment(env)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".pocketctl")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "codex-app-server.state.draining"), []byte(`{"codex_home_id":"`+homeID+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	var executed bool
	l := CodexLauncher{
		Environ: func() []string { return env },
		Acquire: func(context.Context, AcquirePayload) (AcquireResult, error) {
			return AcquireResult{}, context.DeadlineExceeded
		},
		ResolveBinary: func() (string, error) { return "codex", nil },
		Execute:       func(ExecSpec) error { executed = true; return nil },
	}
	if err := l.Run(context.Background(), nil, root); err == nil || !strings.Contains(err.Error(), "retry") || executed {
		t.Fatalf("lost upgrade response: %v, executed %t", err, executed)
	}
	env[1] = "CODEX_HOME=" + filepath.Join(root, "other")
	if err := l.Run(context.Background(), nil, root); err != nil || !executed {
		t.Fatalf("ordinary fallback in other home: %v, executed %t", err, executed)
	}
}

func TestCodexDrainingHandoffsOnlyAcceptsCanonicalGenerationNumbers(t *testing.T) {
	base := filepath.Join(t.TempDir(), "home.state.draining")
	for _, suffix := range []string{".16", ".00016", ".bak", ".0", ".16.tmp", ".-1"} {
		if err := os.WriteFile(base+suffix, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	paths, err := CodexDrainingHandoffs(base)
	if err != nil || len(paths) != 2 || paths[0] != base || paths[1] != base+".16" {
		t.Fatalf("handoffs: %q %v", paths, err)
	}
}
