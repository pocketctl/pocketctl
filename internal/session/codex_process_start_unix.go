//go:build !windows

package session

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
)

type codexCommandFactory func(binary, socketPath string) *exec.Cmd

func startCodexAppServer(ctx context.Context, binary, version string, generation uint64) (*codexAppServerRuntime, error) {
	return startCodexAppServerForHome(ctx, binary, version, generation, "", "")
}

func startCodexAppServerForHome(ctx context.Context, binary, version string, generation uint64, homeID, home string) (*codexAppServerRuntime, error) {
	return startCodexAppServerWithFactoryForHome(ctx, binary, version, generation, homeID, home, 10*time.Second, func(binary, socketPath string) *exec.Cmd {
		return exec.Command(binary, "app-server", "-c", "thread_unload_delay_secs=0", "--listen", "unix://"+socketPath)
	})
}

func adoptCodexAppServer(ctx context.Context, state *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
	identity, matched := codexHandoffProcessIdentity(state)
	if !matched {
		return nil, fmt.Errorf("Codex app-server handoff process identity does not match")
	}
	client, err := codexapp.DialUnix(ctx, state.Endpoint)
	if err != nil {
		return nil, err
	}
	var initialized map[string]any
	if err := client.Initialize(ctx, codexInitializeParams(), &initialized); err != nil {
		_ = client.Close()
		return nil, err
	}
	if !codexProcessBirthMatches(state.PID, identity) {
		_ = client.Close()
		return nil, fmt.Errorf("Codex app-server changed during adoption")
	}
	owned := *state
	owned.ProcessStartIdentity = identity
	process, err := platform.InspectProcess(ctx, state.PID)
	if err != nil || !codexHandoffArgsMatch(&owned, process) || !codexProcessBirthMatches(state.PID, identity) {
		_ = client.Close()
		return nil, errors.New("Codex app-server changed during adoption")
	}
	owned.ProcessExecutable = normalizeCwd(process.Executable)
	runtime := &codexAppServerRuntime{PID: state.PID, ProcessStartIdentity: identity, ProcessExecutable: owned.ProcessExecutable, Endpoint: state.Endpoint, RemoteURI: state.RemoteURI, Client: client}
	runtime.Stop = func() error {
		_ = client.Close()
		if err := stopPersistedCodexAppServer(&owned); err != nil {
			return err
		}
		return waitForCodexProcessExit(context.Background(), owned.PID, identity)
	}
	return runtime, nil
}

func stopPersistedCodexAppServer(state *daemon.CodexAppServerState) error {
	if state == nil || state.PID <= 0 {
		return fmt.Errorf("invalid Codex app-server handoff")
	}
	_, matched := codexHandoffProcessIdentity(state)
	if !matched {
		return nil
	}
	if err := syscall.Kill(-state.PID, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	if state.Endpoint != "" {
		_ = os.Remove(state.Endpoint)
		_ = os.Remove(state.Endpoint + ".tui-epoch")
	}
	return nil
}

func startCodexAppServerWithFactory(ctx context.Context, binary, _ string, generation uint64, timeout time.Duration, factory codexCommandFactory) (*codexAppServerRuntime, error) {
	return startCodexAppServerWithFactoryForHome(ctx, binary, "", generation, "", "", timeout, factory)
}

func startCodexAppServerWithFactoryForHome(ctx context.Context, binary, _ string, generation uint64, homeID, home string, timeout time.Duration, factory codexCommandFactory) (*codexAppServerRuntime, error) {
	return startCodexAppServerWithIdentity(ctx, binary, generation, homeID, home, timeout, factory, platform.ProcessStartIdentity)
}

// The identity seam lets tests exercise a kernel identity-query failure without
// racing a short-lived process or changing global process-control behavior.
func startCodexAppServerWithIdentity(ctx context.Context, binary string, generation uint64, homeID, home string, timeout time.Duration, factory codexCommandFactory, identify func(int) (string, error)) (*codexAppServerRuntime, error) {
	dir, err := codexRuntimeDir()
	if err != nil {
		return nil, err
	}
	name := fmt.Sprintf("app-%d.sock", generation)
	if homeID != "" {
		suffix := strings.TrimPrefix(homeID, "codex-home-")
		if len(suffix) > 12 {
			suffix = suffix[:12]
		}
		name = fmt.Sprintf("app-%s-%d.sock", suffix, generation)
	}
	socketPath := filepath.Join(dir, name)
	if PilotEnabled() {
		m, e := ReadPilotManifest()
		if e != nil {
			return nil, e
		}
		found := false
		for _, r := range m.Roots {
			if r.Home == home && r.Role == "source" {
				found = true
			}
		}
		if !found {
			return nil, ErrPilotDenied
		}
		socketPath = filepath.Join(home, fmt.Sprintf("pilot-%d.sock", generation))
		if len(socketPath) > 102 {
			return nil, ErrPilotDenied
		}
	}
	if err := os.Remove(socketPath); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	cmd := factory(binary, socketPath)
	if home != "" {
		cmd.Env = append(cmd.Env, "CODEX_HOME="+home)
	}
	// Pin the app-server to the stable runtime dir instead of inheriting the
	// daemon's cwd: a daemon started inside a worktree (or any directory later
	// removed) leaves the app-server with a dead cwd, and Codex rejects turns
	// with "invalid cwd: No such file or directory" once that happens.
	cmd.Dir = dir
	cmd.Env = codexCommandEnvironment(os.Environ(), cmd.Env)
	cmd.Env = codexAppServerEnv(cmd.Env)
	cmd.Env = append(cmd.Env, "POCKETCTL_CODEX_SOCKET="+socketPath)
	cmd.Args, cmd.Env, err = applyManagedTaskToolsCommand("codex", cmd.Args, cmd.Env)
	if err != nil {
		return nil, err
	}
	bound, err := pilotConstrain(cmd, socketPath)
	if err != nil {
		return nil, err
	}
	stderr := &codexStartupStderr{}
	phase := "start"
	defer func() { stderr.finish(phase, generation) }()
	// Stdout goes directly to the null device. Retain the read side of
	// stderr so a daemon re-exec never breaks a live app-server's pipe.
	stderrReader, stderrWriter, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = stderrWriter
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = cmd.Start()
	_ = stderrWriter.Close()
	if err != nil {
		_ = stderrReader.Close()
		return nil, fmt.Errorf("start Codex app-server: %w", err)
	}
	// The child has its own copy of the writer. Keep the diagnostic sink
	// available to startup checks and join the reader before logging a
	// failure, even when a grandchild has inherited stderr.
	cmd.Stderr = stderr
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		defer stderrReader.Close()
		_, _ = io.Copy(stderr, stderrReader)
	}()
	defer func() {
		if phase != "" {
			select {
			case <-drained:
			case <-time.After(time.Second):
				_ = stderrReader.Close()
			}
		}
	}()
	phase = "process_identity"
	processIdentity, err := identify(cmd.Process.Pid)
	if err != nil || processIdentity == "" {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if err == nil {
			err = errors.New("empty process start identity")
		}
		return nil, fmt.Errorf("identify Codex app-server process: %w", err)
	}
	wait := make(chan error, 1)
	go func() { wait <- cmd.Wait() }()
	var stopOnce sync.Once
	stop := func() error {
		var stopErr error
		stopOnce.Do(func() {
			if codexProcessBirthMatches(cmd.Process.Pid, processIdentity) {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
			}
			select {
			case stopErr = <-wait:
			case <-time.After(2 * time.Second):
				if codexProcessBirthMatches(cmd.Process.Pid, processIdentity) {
					_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				}
				stopErr = <-wait
			}
			// SIGTERM/SIGKILL are expected outcomes of this explicit stop.
			var exit *exec.ExitError
			if errors.As(stopErr, &exit) {
				if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() && (status.Signal() == syscall.SIGTERM || status.Signal() == syscall.SIGKILL) {
					stopErr = nil
				}
			}
			_ = os.Remove(socketPath)
			_ = os.Remove(socketPath + ".tui-epoch")
		})
		return stopErr
	}

	readyCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var client *codexapp.Client
	for client == nil {
		select {
		case processErr := <-wait:
			phase = "early_exit"
			if processErr == nil {
				return nil, errors.New("Codex app-server exited before ready")
			}
			return nil, fmt.Errorf("Codex app-server exited before ready: %w", processErr)
		case <-readyCtx.Done():
			phase = "readiness_timeout"
			_ = stop()
			return nil, fmt.Errorf("Codex app-server readiness timeout: %w", readyCtx.Err())
		case <-time.After(20 * time.Millisecond):
		}
		info, statErr := os.Stat(socketPath)
		if statErr != nil {
			continue
		}
		if info.Mode()&os.ModeSocket == 0 {
			phase = "endpoint_type"
			_ = stop()
			return nil, fmt.Errorf("Codex app-server endpoint is not a Unix socket")
		}
		// Unix listeners are commonly created using the process umask before the
		// child can tighten their mode. The runtime directory is already private,
		// and the daemon owns this exact per-generation path, so enforce the final
		// socket mode here before making the endpoint reachable to any client.
		if info.Mode().Perm() != 0o600 {
			if chmodErr := os.Chmod(socketPath, 0o600); chmodErr != nil {
				phase = "socket_permissions"
				_ = stop()
				return nil, fmt.Errorf("make Codex app-server socket private: %w", chmodErr)
			}
		}
		client, err = codexapp.DialUnix(readyCtx, socketPath)
		if err != nil {
			client = nil
			continue
		}
		var initialized map[string]any
		if err = client.Initialize(readyCtx, codexInitializeParams(), &initialized); err != nil {
			_ = client.Close()
			client = nil
		}
	}
	phase = ""
	stderr.finish("", generation)
	process, err := platform.InspectProcess(readyCtx, cmd.Process.Pid)
	if err != nil || !codexProcessBirthMatches(cmd.Process.Pid, processIdentity) {
		_ = client.Close()
		_ = stop()
		return nil, errors.New("Codex app-server process changed before ready")
	}
	runtime := &codexAppServerRuntime{pilot: bound, stderrPipe: stderrReader, launch: computerUseLaunchFromEnv(cmd.Env), PID: cmd.Process.Pid, ProcessStartIdentity: processIdentity, ProcessExecutable: normalizeCwd(process.Executable), Endpoint: socketPath, RemoteURI: "unix://" + socketPath, Client: client}
	runtime.Stop = func() error {
		_ = client.Close()
		return stop()
	}
	return runtime, nil
}

func codexRuntimeDir() (string, error) {
	if configured := os.Getenv("POCKETCTL_CODEX_RUNTIME_DIR"); configured != "" {
		if !filepath.IsAbs(configured) {
			return "", fmt.Errorf("POCKETCTL_CODEX_RUNTIME_DIR must be an absolute path")
		}
		if err := os.MkdirAll(configured, 0o700); err != nil {
			return "", err
		}
		if err := os.Chmod(configured, 0o700); err != nil {
			return "", err
		}
		return configured, nil
	}
	base := os.TempDir()
	if runtime.GOOS == "darwin" {
		base = "/private/tmp"
	}
	dir := filepath.Join(base, "pocketctl-"+strconv.Itoa(os.Getuid()), "codex")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(filepath.Dir(dir), 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func codexHandoffProcessIdentity(state *daemon.CodexAppServerState) (string, bool) {
	return codexUnixHandoffProcessIdentity(state)
}

func probeCodexTerminalEndpoint(ctx context.Context, runtime *codexAppServerRuntime) error {
	info, err := os.Stat(runtime.Endpoint)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o600 {
		return errors.New("Codex app-server socket must be private (0600)")
	}
	client, err := codexapp.DialUnix(ctx, runtime.Endpoint)
	if err != nil {
		return err
	}
	defer client.Close()
	var initialized map[string]any
	return client.Initialize(ctx, codexInitializeParams(), &initialized)
}
