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
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/config"
)

// Codex acquire may copy a native distribution and cold-probe its schema.
const codexAcquireTimeout = 45 * time.Second

const codexOriginatorOverrideEnv = "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"

type CodexLauncher struct {
	Acquire        func(context.Context, AcquirePayload) (AcquireResult, error)
	BindLease      func(context.Context, LeaseBindPayload) error
	Release        func(context.Context, ReleasePayload) error
	ResolveBinary  func() (string, error)
	Execute        func(ExecSpec) error
	Environ        func() []string
	Stdin          io.Reader
	Stderr         io.Writer
	Timeout        time.Duration
	AcquireTimeout time.Duration
}

func NewCodexLauncher() CodexLauncher {
	client := NewAgentClient("", AgentCodex)
	return CodexLauncher{
		Acquire: func(ctx context.Context, payload AcquirePayload) (AcquireResult, error) {
			// Persist intent before IPC so a killed launcher or daemon leaves an
			// unknown outcome, including during a mixed-version upgrade.
			o := CodexLaunchObservation{Intent: payload.Intent, Stage: CodexStageLauncher, Outcome: CodexUnconfirmed}
			_ = RecordCodexLaunch(payload.OperationID, o)
			result, err := client.Acquire(ctx, payload)
			if errors.Is(err, errAgentControlConnect) {
				o.Outcome = CodexNoConnection
				_ = RecordCodexLaunch(payload.OperationID, o)
			}
			return result, err
		},
		BindLease:      client.BindLease,
		Release:        client.Release,
		ResolveBinary:  resolveLauncherCodex,
		Execute:        executeOpenCode,
		Environ:        os.Environ,
		Stderr:         os.Stderr,
		Timeout:        DefaultLauncherTimeout,
		AcquireTimeout: codexAcquireTimeout,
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
	if l.Stdin == nil {
		l.Stdin = os.Stdin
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
	env := l.Environ()
	managedEnv, resolveHomeErr := codexLauncherHomeEnvironment(env, plan.CWD)
	if resolveHomeErr != nil {
		managedEnv = env
	}
	reconnectPlan, reconnect, reconnectErr := planCodexReconnect(args, cwd, managedEnv)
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
		return l.Execute(ExecSpec{Path: binary, Args: plan.NativeArgs, Env: codexCLIEnvironment(env), Dir: plan.CWD})
	}
	if resolveHomeErr != nil {
		return resolveHomeErr
	}
	env = managedEnv
	codexHomeID, homeErr := CodexHomeIDFromEnvironment(env)
	if homeErr != nil {
		return homeErr
	}

	if plan.parseErr != nil {
		return plan.parseErr
	}
	if plan.selection != nil {
		id, err := uuid.Parse(plan.SessionID)
		if err == nil {
			plan.selectThread(id.String())
		} else {
			thread, err := l.resolveResumeSelection(ctx, plan, env, codexHomeID)
			if errors.Is(err, errCodexPickerCanceled) {
				return nil
			}
			if err != nil {
				return fmt.Errorf("PocketCtl managed resume: %w", err)
			}
			plan.selectThread(thread)
		}
	}
	acquire := l.Acquire
	if acquire == nil {
		acquire = NewCodexLauncher().Acquire
	}
	fullAccess := plan.selection != nil && plan.selection.fullAccess
	requestCtx, cancel := context.WithTimeout(ctx, l.AcquireTimeout)
	result, err := acquire(requestCtx, AcquirePayload{
		ResumeFullAccess: fullAccess,
		PackageSource:    true,
		GenerationHint:   plan.GenerationHint,
		TUIBridge:        runtime.GOOS == "linux" || runtime.GOOS == "darwin",
		CWD:              plan.CWD, Intent: plan.Intent, SessionID: plan.SessionID,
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
		if plan.Intent == IntentResume {
			return fmt.Errorf("PocketCtl managed resume unavailable (%s); retry or explicitly use --native", oneLine(reason))
		}
		fmt.Fprintf(l.Stderr, "pocketctl: managed Codex unavailable; starting native Codex (%s)\n", oneLine(reason))
		binary, valid := validatedRealAgentPath(result.RealBinary)
		if !valid {
			binary, err = l.ResolveBinary()
			if err != nil {
				return err
			}
		}
		return l.Execute(ExecSpec{Path: binary, Args: args, Env: codexCLIEnvironment(env), Dir: plan.CWD})
	}
	if result.LeaseID != "" {
		release := l.Release
		if release == nil {
			release = NewAgentClient("", AgentCodex).Release
		}
		defer func() {
			releaseCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = release(releaseCtx, ReleasePayload{LeaseID: result.LeaseID})
		}()
	}
	if fullAccess {
		if !result.ResumeFullAccessConfirmed || result.ResolvedSessionID != plan.SessionID {
			return errors.New("daemon did not confirm the requested Codex resume permissions on this thread; retry with a compatible daemon")
		}
		// Codex rejects this CLI preset with --remote on resume. The daemon
		// confirmed the same effective settings on this thread before leasing.
		i := plan.selection.permissionArg
		plan.TUIArgs = append(plan.TUIArgs[:i], plan.TUIArgs[i+1:]...)
	}
	if result.Reason != "" {
		fmt.Fprintf(l.Stderr, "pocketctl: %s\n", oneLine(result.Reason))
	}
	managedBinary, valid := validatedRealAgentPath(result.RealBinary)
	if !valid || result.RemoteURI == "" {
		return errors.New("daemon returned an incomplete managed Codex runtime")
	}
	spec := ExecSpec{
		Path: managedBinary, Args: plan.ManagedArgs(result.RemoteURI), Env: codexCLIEnvironment(env), Dir: plan.CWD,
	}
	if result.CodexNPMRoot != "" {
		spec.Env = codexNPMReleaseEnvironment(spec.Env, result.CodexNPMRoot)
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

// CodexDrainingHandoffs returns the legacy slot and canonical numbered
// siblings. Editor backups and unrelated files are never handoff records.
func CodexDrainingHandoffs(base string) ([]string, error) {
	paths := []string{base}
	entries, err := os.ReadDir(filepath.Dir(base))
	if errors.Is(err, os.ErrNotExist) {
		return paths, nil
	}
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		suffix, ok := strings.CutPrefix(e.Name(), filepath.Base(base)+".")
		if !ok {
			continue
		}
		n, err := strconv.ParseUint(suffix, 10, 64)
		if err == nil && n > 0 && strconv.FormatUint(n, 10) == suffix {
			paths = append(paths, filepath.Join(filepath.Dir(base), e.Name()))
		}
	}
	return paths, nil
}

// A lost IPC response during an upgrade must not start a separate native writer.
// Only this user's handoff for the requested home is evidence of an upgrade.
func codexUpgradeHandoffExists(homeID string) bool {
	home, err := config.HomeDir()
	if err != nil || homeID == "" || filepath.Base(homeID) != homeID {
		return false
	}
	dir := filepath.Join(home, ".pocketctl")
	var candidates []string
	for _, path := range []string{filepath.Join(dir, "codex-app-server.state.draining"), filepath.Join(dir, "codex-home-runtimes", homeID+".state.draining")} {
		more, _ := CodexDrainingHandoffs(path)
		candidates = append(candidates, more...)
	}
	for _, name := range candidates {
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
