//go:build windows

package session

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
	gopsnet "github.com/shirou/gopsutil/v3/net"
	"golang.org/x/sys/windows"
)

var codexWebSocketListenRE = regexp.MustCompile(`listening on:\s*(ws://127\.0\.0\.1:\d+)`)

func codexPrivateProjectStarter(_ string) codexRuntimeStarter { return nil }

func startCodexAppServer(ctx context.Context, binary, _ string, _ uint64) (*codexAppServerRuntime, error) {
	return startCodexAppServerForHome(ctx, binary, "", 0, "", "")
}

func startCodexAppServerForHome(ctx context.Context, binary, _ string, _ uint64, _, home string) (*codexAppServerRuntime, error) {
	cmd := exec.Command(binary, "app-server", "-c", "thread_unload_delay_secs=0", "--listen", "ws://127.0.0.1:0")
	// Pin the app-server to a stable dir instead of inheriting the daemon's
	// cwd: a removed start directory leaves Codex rejecting turns with
	// "invalid cwd: No such file or directory".
	cmd.Dir = os.TempDir()
	cmd.Env = os.Environ()
	if home != "" {
		cmd.Env = codexCommandEnvironment(cmd.Env, []string{"CODEX_HOME=" + home})
	}
	cmd.Env = codexAppServerEnv(cmd.Env)
	var err error
	cmd.Args, cmd.Env, err = applyManagedTaskToolsCommand("codex", cmd.Args, cmd.Env)
	if err != nil {
		return nil, err
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	reader, writer := io.Pipe()
	cmd.Stdout, cmd.Stderr = writer, writer
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start Codex app-server: %w", err)
	}
	wait := make(chan error, 1)
	go func() {
		wait <- cmd.Wait()
		_ = writer.Close()
	}()
	endpointCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(make([]byte, 64<<10), 1<<20)
		for scanner.Scan() {
			if match := codexWebSocketListenRE.FindStringSubmatch(scanner.Text()); len(match) == 2 {
				select {
				case endpointCh <- match[1]:
				default:
				}
			}
		}
	}()

	readyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var endpoint string
	select {
	case endpoint = <-endpointCh:
	case err := <-wait:
		return nil, fmt.Errorf("Codex app-server exited before ready: %w", err)
	case <-readyCtx.Done():
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("Codex app-server readiness timeout: %w", readyCtx.Err())
	}
	client, err := codexapp.DialWebSocket(readyCtx, endpoint, nil)
	if err != nil {
		_ = cmd.Process.Kill()
		return nil, err
	}
	if err := initializeCodexWindowsClient(readyCtx, client); err != nil {
		_ = client.Close()
		_ = cmd.Process.Kill()
		return nil, err
	}
	identity, valid := codexWindowsListenerIdentity(readyCtx, cmd.Process.Pid, endpoint, "")
	if !valid {
		_ = client.Close()
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("cannot verify Codex process owns %s", endpoint)
	}
	var stopOnce sync.Once
	stop := func() error {
		var stopErr error
		stopOnce.Do(func() {
			_ = client.Close()
			if codexProcessBirthMatches(cmd.Process.Pid, identity) {
				stopErr = cmd.Process.Kill()
			}
			select {
			case <-wait:
			case <-time.After(2 * time.Second):
			}
		})
		return stopErr
	}
	return &codexAppServerRuntime{PID: cmd.Process.Pid, ProcessStartIdentity: identity, Endpoint: endpoint, RemoteURI: endpoint, Client: client, Stop: stop}, nil
}

func adoptCodexAppServer(ctx context.Context, state *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
	identity, ok := codexHandoffProcessIdentity(state)
	if !ok {
		return nil, fmt.Errorf("invalid Codex loopback WebSocket handoff")
	}
	client, err := codexapp.DialWebSocket(ctx, state.Endpoint, nil)
	if err != nil {
		return nil, err
	}
	if err := initializeCodexWindowsClient(ctx, client); err != nil {
		_ = client.Close()
		return nil, err
	}
	if !codexProcessBirthMatches(state.PID, identity) {
		_ = client.Close()
		return nil, fmt.Errorf("Codex process changed during handoff")
	}
	owned := *state
	owned.ProcessStartIdentity = identity
	return &codexAppServerRuntime{
		ProcessStartIdentity: identity, PID: state.PID, Endpoint: state.Endpoint, RemoteURI: state.RemoteURI, Client: client,
		Stop: func() error {
			_ = client.Close()
			if !platform.NewProcessController().IsAlive(state.PID) {
				return nil
			}
			return stopPersistedCodexAppServer(&owned)
		},
	}, nil
}

func stopPersistedCodexAppServer(state *daemon.CodexAppServerState) error {
	if state == nil || state.PID <= 0 {
		return fmt.Errorf("invalid Codex app-server handoff")
	}
	if !platform.NewProcessController().IsAlive(state.PID) {
		return nil
	}
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(state.PID))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	if _, verified := codexHandoffProcessIdentity(state); !verified {
		return fmt.Errorf("cannot verify Codex listener ownership before stopping process")
	}
	return windows.TerminateProcess(h, 0)
}

func initializeCodexWindowsClient(ctx context.Context, client *codexapp.Client) error {
	var initialized map[string]any
	return client.Initialize(ctx, codexInitializeParams(), &initialized)
}

func codexWindowsListenerIdentity(ctx context.Context, pid int, endpoint, expected string) (string, bool) {
	u, err := url.Parse(endpoint)
	if err != nil || pid <= 0 || u.Scheme != "ws" || u.Hostname() != "127.0.0.1" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	if err != nil || port == 0 {
		return "", false
	}
	identity, err := platform.ProcessStartIdentity(pid)
	if err != nil || expected != "" && expected != identity {
		return "", false
	}
	connections, err := gopsnet.ConnectionsPidWithContext(ctx, "tcp4", int32(pid))
	if err != nil {
		return "", false
	}
	for _, c := range connections {
		if c.Pid == int32(pid) && c.Status == "LISTEN" && c.Laddr.IP == "127.0.0.1" && c.Laddr.Port == uint32(port) {
			return identity, codexProcessBirthMatches(pid, identity)
		}
	}
	return "", false
}

func codexHandoffProcessIdentity(state *daemon.CodexAppServerState) (string, bool) {
	if state == nil || state.RemoteURI != state.Endpoint {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	identity, ok := codexWindowsListenerIdentity(ctx, state.PID, state.Endpoint, state.ProcessStartIdentity)
	if !ok {
		return "", false
	}
	if state.ProcessStartIdentity != "" {
		return identity, true
	}
	// An older daemon saved no birth token. Check the exact executable and the
	// ephemeral listener argv as well as the port owner before importing it.
	proc, err := platform.InspectProcess(ctx, state.PID)
	if err != nil || !strings.EqualFold(normalizeCwd(proc.Executable), normalizeCwd(state.Binary)) || len(proc.Args) < 4 || proc.Args[1] != "app-server" {
		return "", false
	}
	for i, arg := range proc.Args[2:] {
		if arg == "--listen" && i+3 < len(proc.Args) && proc.Args[i+3] == "ws://127.0.0.1:0" {
			return identity, codexProcessBirthMatches(state.PID, identity)
		}
	}
	return "", false
}

func probeCodexTerminalEndpoint(ctx context.Context, proc *codexAppServerRuntime) error {
	if _, ok := codexWindowsListenerIdentity(ctx, proc.PID, proc.Endpoint, proc.ProcessStartIdentity); !ok {
		return fmt.Errorf("cannot verify Codex loopback listener")
	}
	client, err := codexapp.DialWebSocket(ctx, proc.Endpoint, nil)
	if err != nil {
		return err
	}
	defer client.Close()
	return initializeCodexWindowsClient(ctx, client)
}
