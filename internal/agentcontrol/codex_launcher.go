package agentcontrol

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
)

const codexOriginatorOverrideEnv = "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"

type CodexLauncher struct {
	Acquire        func(context.Context, AcquirePayload) (AcquireResult, error)
	BindLease      func(context.Context, LeaseBindPayload) error
	Release        func(context.Context, ReleasePayload) error
	ResolveBinary  func() (string, error)
	Execute        func(ExecSpec) error
	Environ        func() []string
	Stderr         io.Writer
	Timeout        time.Duration
	AcquireTimeout time.Duration
}

func NewCodexLauncher() CodexLauncher {
	client := NewAgentClient("", AgentCodex)
	return CodexLauncher{
		Acquire: func(ctx context.Context, payload AcquirePayload) (AcquireResult, error) {
			return client.Acquire(ctx, payload)
		},
		BindLease:      client.BindLease,
		Release:        client.Release,
		ResolveBinary:  resolveLauncherCodex,
		Execute:        executeOpenCode,
		Environ:        os.Environ,
		Stderr:         os.Stderr,
		Timeout:        DefaultLauncherTimeout,
		AcquireTimeout: DefaultAcquireTimeout,
	}
}

func (l CodexLauncher) Run(ctx context.Context, args []string, cwd string) error {
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	plan := PlanCodex(args, cwd)
	if l.Environ == nil {
		l.Environ = os.Environ
	}
	if l.Stderr == nil {
		l.Stderr = io.Discard
	}
	if l.Execute == nil {
		l.Execute = executeOpenCode
	}
	if l.ResolveBinary == nil {
		l.ResolveBinary = resolveLauncherCodex
	}
	if l.Timeout <= 0 {
		l.Timeout = DefaultLauncherTimeout
	}
	if l.AcquireTimeout <= 0 {
		l.AcquireTimeout = l.Timeout
	}
	reconnectPlan, reconnect, reconnectErr := planCodexReconnect(args, cwd, l.Environ())
	if reconnectErr != nil {
		return reconnectErr
	}
	if reconnect {
		plan = reconnectPlan
	}
	if plan.Mode == LaunchNative {
		binary, err := l.ResolveBinary()
		if err != nil {
			return err
		}
		return l.Execute(ExecSpec{Path: binary, Args: plan.NativeArgs, Env: codexCLIEnvironment(l.Environ()), Dir: plan.CWD})
	}
	codexHomeID, homeErr := CodexHomeIDFromEnvironment(l.Environ())
	if homeErr != nil {
		return homeErr
	}

	acquire := l.Acquire
	if acquire == nil {
		acquire = NewCodexLauncher().Acquire
	}
	requestCtx, cancel := context.WithTimeout(ctx, l.AcquireTimeout)
	result, err := acquire(requestCtx, AcquirePayload{
		GenerationHint: plan.GenerationHint,
		TUIBridge:      runtime.GOOS == "linux" || runtime.GOOS == "darwin",
		CWD:            plan.CWD, Intent: plan.Intent, SessionID: plan.SessionID,
		OperationID: newOperationID(), CodexHomeID: codexHomeID,
	})
	cancel()
	if err != nil || result.Mode != string(LaunchManaged) {
		reason := "daemon unavailable"
		var protocolErr *ProtocolError
		if errors.As(err, &protocolErr) {
			if protocolErr.Message != "" {
				reason = protocolErr.Message
			} else {
				reason = protocolErr.Code
			}
		} else if errors.Is(err, context.DeadlineExceeded) {
			reason = "runtime acquire timed out"
		} else if errors.Is(err, context.Canceled) {
			reason = "runtime acquire canceled"
		} else if err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				reason = "runtime acquire timed out"
			} else {
				reason = err.Error()
			}
		} else if result.Reason != "" {
			reason = result.Reason
		}
		if protocolErr != nil && protocolErr.Code == ErrCodexUpgrade || err != nil && codexUpgradeHandoffExists(codexHomeID) {
			return fmt.Errorf("PocketCtl managed upgrade: %s (retry, or use --native for a local session)", oneLine(reason))
		}
		if reconnect {
			return fmt.Errorf("PocketCtl reconnect unavailable (%s); check pocketctl daemon status and pocketctl agent codex status, then retry with the original CODEX_HOME; no native fallback was started", oneLine(reason))
		}
		fmt.Fprintf(l.Stderr, "pocketctl: managed Codex unavailable; starting native Codex (%s)\n", oneLine(reason))
		binary, valid := validatedRealAgentPath(result.RealBinary)
		if !valid {
			binary, err = l.ResolveBinary()
			if err != nil {
				return err
			}
		}
		return l.Execute(ExecSpec{Path: binary, Args: args, Env: codexCLIEnvironment(l.Environ()), Dir: plan.CWD})
	}
	if result.Reason != "" {
		fmt.Fprintf(l.Stderr, "pocketctl: %s\n", oneLine(result.Reason))
	}
	managedBinary, valid := validatedRealAgentPath(result.RealBinary)
	if !valid || result.RemoteURI == "" {
		return errors.New("daemon returned an incomplete managed Codex runtime")
	}
	spec := ExecSpec{
		Path: managedBinary, Args: plan.ManagedArgs(result.RemoteURI), Env: codexCLIEnvironment(l.Environ()), Dir: plan.CWD,
	}
	if result.LeaseID != "" {
		bind := l.BindLease
		if bind == nil {
			bind = NewAgentClient("", AgentCodex).BindLease
		}
		spec.OnStart = func(pid int) error {
			bindCtx, bindCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer bindCancel()
			return bind(bindCtx, LeaseBindPayload{LeaseID: result.LeaseID, PID: pid})
		}
	}
	if result.TUIBridge {
		err = l.runBridgedTUI(result, plan, spec)
	} else {
		err = l.Execute(spec)
	}
	if result.LeaseID != "" {
		release := l.Release
		if release == nil {
			release = NewAgentClient("", AgentCodex).Release
		}
		releaseCtx, releaseCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = release(releaseCtx, ReleasePayload{LeaseID: result.LeaseID})
		releaseCancel()
	}
	return err
}

func codexCLIEnvironment(env []string) []string {
	env = stripLauncherInternalEnv(env)
	out := make([]string, 0, len(env))
	prefix := codexOriginatorOverrideEnv + "="
	for _, item := range env {
		if strings.HasPrefix(item, prefix) {
			continue
		}
		out = append(out, item)
	}
	return out
}

func resolveLauncherCodex() (string, error) {
	return resolveLauncherCodexWithResolver(NewBinaryResolver())
}

func resolveLauncherCodexWithResolver(resolver BinaryResolver) (string, error) {
	cfg, err := LoadConfig()
	if err == nil && cfg.Codex.RealBinary != "" {
		// Stored release paths are remapped to the standalone `current`
		// alias so deployments enabled before a Codex self-update follow
		// the active release without any config write-back.
		if resolved, ok := validatedRealAgentPath(normalizeCodexStandaloneBinary(cfg.Codex.RealBinary)); ok &&
			!sameResolvedPath(resolved, cfg.Codex.ShimPath) && !sameResolvedPath(resolved, defaultCodexShimPath()) {
			return resolved, nil
		}
	}
	if hint, ok := validatedLauncherRealBinaryHint(); ok {
		if resolved, ok := validatedRealAgentPath(normalizeCodexStandaloneBinary(hint)); ok {
			return resolved, nil
		}
	}
	if err != nil {
		path, _, resolveErr := ResolveConfiguredCodex()
		return path, resolveErr
	}
	path, _, err := resolver.ResolveCodex(cfg.Codex)
	return path, err
}

// A lost IPC response during an upgrade must not start a separate native writer.
// Only this user's handoff for the requested home is evidence of an upgrade.
func codexUpgradeHandoffExists(homeID string) bool {
	home, err := config.HomeDir()
	if err != nil || homeID == "" || filepath.Base(homeID) != homeID {
		return false
	}
	dir := filepath.Join(home, ".pocketctl")
	for _, name := range []string{filepath.Join(dir, "codex-app-server.state.draining"), filepath.Join(dir, "codex-home-runtimes", homeID+".state.draining")} {
		info, err := os.Lstat(name)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		f, err := os.Open(name)
		if err != nil {
			continue
		}
		var state struct {
			HomeID string `json:"codex_home_id"`
		}
		err = json.NewDecoder(io.LimitReader(f, 128<<10)).Decode(&state)
		f.Close()
		if err == nil && state.HomeID == homeID {
			return true
		}
	}
	return false
}
