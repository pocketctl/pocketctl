package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/approval"
	"github.com/pocketctl/pocketctl/internal/i18n"
)

var removeLegacyClaudeUserHook = approval.RemoveUserHook

func daemonAgentPromptContext(noPrompt bool, restartReadyFile string, daemonChild bool, inputMode os.FileMode) agentcontrol.PromptContext {
	return agentcontrol.PromptContext{
		IsTTY:         inputMode&os.ModeCharDevice != 0,
		NoAgentPrompt: noPrompt,
		IsDaemonChild: daemonChild,
		IsRestart:     restartReadyFile != "",
	}
}

func maybePromptOpenCodeForDaemon(noPrompt bool, restartReadyFile string) {
	var mode os.FileMode
	if info, err := os.Stdin.Stat(); err == nil {
		mode = info.Mode()
	}
	promptContext := daemonAgentPromptContext(noPrompt, restartReadyFile, os.Getenv("POCKETCTL_DAEMON_CHILD") == "1", mode)
	agentcontrol.MaybePromptOpenCode(context.Background(), os.Stdin, os.Stdout, promptContext, agentcontrol.NewInstaller())
}

func daemonAgentAutoEnableContext(skip bool, restartReadyFile string, daemonChild bool) agentcontrol.AutoEnableContext {
	return agentcontrol.AutoEnableContext{
		Skip:          skip,
		IsDaemonChild: daemonChild,
		IsRestart:     restartReadyFile != "",
	}
}

func maybeAutoEnableAgentsForDaemon(skip bool, restartReadyFile string) agentcontrol.AutoEnableResult {
	start := daemonAgentAutoEnableContext(skip, restartReadyFile, os.Getenv("POCKETCTL_DAEMON_CHILD") == "1")
	return agentcontrol.AutoEnableAgents(context.Background(), os.Stderr, start, agentcontrol.NewInstaller())
}

func printDaemonAgentStartupStatus(output io.Writer, result agentcontrol.AutoEnableResult, skipped bool) {
	manager := agentcontrol.NewInstaller()
	statuses := make([]agentcontrol.Status, 0, 2)
	ctx := context.Background()
	for _, agent := range []string{agentcontrol.AgentOpenCode, agentcontrol.AgentCodex} {
		statuses = append(statuses, manager.StatusAgent(ctx, agent))
	}
	for _, line := range daemonAgentStartupLines(statuses, result, skipped) {
		fmt.Fprintln(output, line)
	}
}

func daemonAgentStartupLines(statuses []agentcontrol.Status, result agentcontrol.AutoEnableResult, skipped bool) []string {
	warnings := make(map[string]string, len(result.Warnings))
	for _, warning := range result.Warnings {
		if warning.Err != nil {
			warnings[warning.Agent] = warning.Err.Error()
		}
	}
	lines := make([]string, 0, len(statuses)+1)
	lines = append(lines, i18n.T("daemon.agent_status_header"))
	for _, status := range statuses {
		enable := ""
		if warning := warnings[status.Agent]; warning != "" {
			if status.State == agentcontrol.StateEnabled {
				enable = i18n.T("daemon.agent_enable_fallback", warning)
			} else {
				enable = i18n.T("daemon.agent_enable_failed", warning)
			}
		} else {
			switch status.State {
			case agentcontrol.StateEnabled:
				enable = i18n.T("daemon.agent_enable_success")
			case agentcontrol.StateDisabled:
				enable = i18n.T("daemon.agent_enable_disabled")
			default:
				if skipped {
					enable = i18n.T("daemon.agent_enable_skipped")
				} else {
					enable = i18n.T("daemon.agent_enable_not_enabled")
				}
			}
		}
		version := strings.TrimSpace(status.Version)
		if version == "" {
			version = "-"
		}
		lines = append(lines, i18n.T("daemon.agent_status_line", status.Agent, yesNo(status.Detected), version, enable))
	}
	return lines
}

func cmdAgent(args []string) {
	if err := runAgentCommand(args, os.Stdout, os.Stderr, agentcontrol.NewInstaller()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runAgentCommand(args []string, stdout, stderr io.Writer, manager any) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Fprintln(stdout, i18n.T("agent.help"))
		return nil
	}
	agent := args[0]
	if agent == "dsh" {
		return runDSHCommand(args[1:], stdout, stderr)
	}
	// ZCode is a read-only observer, not a managed (launcher-shim) agent. It has
	// its own `sync` subcommand and must NOT be routed through the opencode/codex
	// launcher manager. Dispatch it before the managed-agent gate below.
	if agent == zcodeAgentType {
		if len(args) > 1 && args[1] == "quota" {
			return runZcodeQuotaCommand(args[2:], os.Stdin, stdout, stderr)
		}
		return runZcodeSyncCommand(args[1:], stdout, stderr)
	}
	if agent != agentcontrol.AgentOpenCode && agent != agentcontrol.AgentCodex && agent != agentcontrol.AgentClaudeCode {
		return fmt.Errorf("%s", i18n.T("agent.unknown", args[0]))
	}
	if len(args) == 1 || args[1] == "help" || args[1] == "--help" || args[1] == "-h" {
		fmt.Fprintln(stdout, i18n.T("agent."+agent+"_help"))
		return nil
	}
	ctx := context.Background()
	switch args[1] {
	case "repair":
		if agent != agentcontrol.AgentCodex || len(args) < 3 || len(args) > 4 || len(args) == 4 && args[3] != "--registry" {
			return fmt.Errorf("usage: pocketctl agent codex repair <exact-version> [--registry]")
		}
		home, err := agentcontrol.CodexHomeIDFromEnvironment(os.Environ())
		if err != nil {
			return err
		}
		requestCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		defer cancel()
		result, err := agentcontrol.NewAgentClient("", agentcontrol.AgentCodex).RepairCodexRelease(requestCtx, agentcontrol.CodexRepairPayload{Version: args[2], HomeID: home, Registry: len(args) == 4})
		if err != nil {
			return err
		}
		fmt.Fprintln(stdout, i18n.T("agent.codex_repair_complete", args[2], result.Generations))
		return nil
	case "computer-use":
		if agent != agentcontrol.AgentCodex {
			return fmt.Errorf("computer-use requires codex")
		}
		return runCodexComputerUse(ctx, args[2:], stdout)
	case "submit":
		if agent != agentcontrol.AgentCodex {
			return fmt.Errorf("%s", i18n.T("agent.unknown_action", agent, args[1]))
		}
		return runCodexTerminalSubmit(args[2:], os.Stdin, stdout, stderr)
	case "enable":
		fs := flag.NewFlagSet("agent opencode enable", flag.ContinueOnError)
		fs.SetOutput(stderr)
		noShellProfile := fs.Bool("no-shell-profile", false, i18n.T("agent.no_shell_profile"))
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		path, _, err := detectManagedAgent(ctx, manager, agent)
		if err != nil {
			return err
		}
		status, err := enableManagedAgent(ctx, manager, agent, path, agentcontrol.EnableOptions{NoShellProfile: *noShellProfile, DecisionSource: agentcontrol.SourceCommand})
		if err != nil {
			return err
		}
		// Claude Code enable gets a research-preview notice. Design §Task 3:
		// "enable 时显示 research-preview 和 preview-data 警告,并要求用户
		// 明确执行命令;daemon 自动启动不得静默 auto-enable Claude".
		if agent == agentcontrol.AgentClaudeCode {
			if err := removeLegacyClaudeUserHook(); err != nil {
				fmt.Fprintln(stderr, "pocketctl: legacy Claude user hook cleanup failed:", err)
			}
			fmt.Fprintln(stdout, i18n.T("agent.claude-code_research_preview"))
		}
		fmt.Fprintln(stdout, i18n.T("agent.enabled", agent, status.RealBinary))
		return nil
	case "disable":
		if len(args) != 2 {
			return fmt.Errorf("%s", i18n.T("agent."+agent+"_help"))
		}
		if err := disableManagedAgent(ctx, manager, agent); err != nil {
			return err
		}
		fmt.Fprintln(stdout, i18n.T("agent.disabled", agent))
		return nil
	case "status":
		if len(args) != 2 {
			return fmt.Errorf("%s", i18n.T("agent."+agent+"_help"))
		}
		printAgentStatus(stdout, statusManagedAgent(ctx, manager, agent))
		return nil
	default:
		return fmt.Errorf("%s", i18n.T("agent.unknown_action", agent, args[1]))
	}
}

func detectManagedAgent(ctx context.Context, manager any, agent string) (string, string, error) {
	if generic, ok := manager.(agentcontrol.MultiAgentManager); ok {
		return generic.DetectAgent(ctx, agent)
	}
	if legacy, ok := manager.(agentcontrol.Manager); ok && agent == agentcontrol.AgentOpenCode {
		return legacy.Detect(ctx)
	}
	return "", "", fmt.Errorf("agent manager does not support %s", agent)
}

func enableManagedAgent(ctx context.Context, manager any, agent, path string, options agentcontrol.EnableOptions) (agentcontrol.Status, error) {
	if generic, ok := manager.(agentcontrol.MultiAgentManager); ok {
		return generic.EnableAgentDetected(ctx, agent, path, options)
	}
	if legacy, ok := manager.(agentcontrol.Manager); ok && agent == agentcontrol.AgentOpenCode {
		return legacy.EnableDetected(ctx, path, options)
	}
	return agentcontrol.Status{}, fmt.Errorf("agent manager does not support %s", agent)
}

func disableManagedAgent(ctx context.Context, manager any, agent string) error {
	if generic, ok := manager.(agentcontrol.MultiAgentManager); ok {
		return generic.DisableAgent(ctx, agent)
	}
	if legacy, ok := manager.(agentcontrol.Manager); ok && agent == agentcontrol.AgentOpenCode {
		return legacy.Disable(ctx)
	}
	return fmt.Errorf("agent manager does not support %s", agent)
}

func statusManagedAgent(ctx context.Context, manager any, agent string) agentcontrol.Status {
	if generic, ok := manager.(agentcontrol.MultiAgentManager); ok {
		return generic.StatusAgent(ctx, agent)
	}
	if legacy, ok := manager.(agentcontrol.Manager); ok && agent == agentcontrol.AgentOpenCode {
		return legacy.Status(ctx)
	}
	return agentcontrol.Status{Agent: agent, State: agentcontrol.StateUndecided, Error: "agent manager unsupported"}
}

func printAgentStatus(output io.Writer, status agentcontrol.Status) {
	fmt.Fprintln(output, i18n.T("agent.status_agent", displayValue(status.Agent)))
	fmt.Fprintln(output, i18n.T("agent.status_detected", yesNo(status.Detected)))
	fmt.Fprintln(output, i18n.T("agent.status_version", displayValue(status.Version)))
	fmt.Fprintln(output, i18n.T("agent.status_state", status.State))
	fmt.Fprintln(output, i18n.T("agent.status_effective", displayValue(status.EffectiveMode)))
	fmt.Fprintln(output, i18n.T("agent.status_binary", displayValue(status.RealBinary)))
	fmt.Fprintln(output, i18n.T("agent.status_launcher", displayValue(status.ShimPath)))
	fmt.Fprintln(output, i18n.T("agent.status_path", yesNo(status.PathActive)))
	fmt.Fprintln(output, i18n.T("agent.status_runtime", yesNo(status.RuntimeReachable)))
	if store := status.CodexStorage; store != nil {
		fmt.Fprintln(output, i18n.T("agent.codex_cache_status", codexByteCount(store.CacheBytes), codexByteCount(store.AvailableBytes)))
	}
	if report := status.CodexLaunchReport; report != nil {
		fmt.Fprintln(output, i18n.T("agent.codex_launch_window", report.Requests, report.NoConnection, report.Unconfirmed, report.Exposed, report.UnknownExposure))
		fmt.Fprintln(output, i18n.T("agent.codex_launch_outcomes", report.TargetSelected, report.OtherSelected, report.OldClientFailed, report.ExposedFailed))
		if report.DaemonVersionCounts != "" {
			fmt.Fprintln(output, i18n.T("agent.codex_launch_versions", report.DaemonVersionCounts))
		}
		fmt.Fprintln(output, i18n.T("agent.codex_launch_device", yesNo(report.Requests > 0), codexObservedMember(report.Exposed > 0, report.UnknownExposure), codexObservedMember(report.OtherSelected > 0 || report.OldClientFailed > 0, report.UnknownExposure)))
	}
	for _, g := range status.CodexGenerations {
		key := "agent.status_codex_current"
		if g.Draining {
			key = "agent.status_codex_draining"
		}
		fmt.Fprintln(output, i18n.T(key, g.HomeID, g.Generation, g.Version, g.Leases))
		fmt.Fprintln(output, i18n.T("agent.codex_rss", codexByteCount(g.ResidentBytes)))
		if len(g.RetirementBlockers) > 0 {
			fmt.Fprintln(output, i18n.T("agent.codex_retirement_blockers", strings.Join(g.RetirementBlockers, ", ")))
		}
		if g.LastRetirementCheck != "" {
			fmt.Fprintln(output, i18n.T("agent.codex_retirement_last", g.LastRetirementCheck))
		}
		if g.ClientRelease != "" {
			label := g.ClientRelease
			switch label {
			case "cached", "legacy", "installed", "missing", "installation-unverified":
				label = i18n.T("agent.codex_client." + label)
			}
			fmt.Fprintln(output, i18n.T("agent.codex_client_release", label))
		}
	}
	if status.Error != "" {
		fmt.Fprintln(output, i18n.T("agent.status_error", status.Error))
	}
	if status.CapabilityReason != "" {
		fmt.Fprintln(output, i18n.T("agent.status_capability", status.CapabilityReason))
	}
}

func codexObservedMember(observed bool, unknown int) string {
	if !observed && unknown > 0 {
		return i18n.T("agent.codex_unknown")
	}
	return yesNo(observed)
}

func codexByteCount(v *uint64) string {
	if v == nil {
		return i18n.T("agent.codex_unknown")
	}
	return fmt.Sprintf("%.1f MiB", float64(*v)/(1<<20))
}

func yesNo(value bool) string {
	if value {
		return i18n.T("agent.yes")
	}
	return i18n.T("agent.no")
}

func displayValue(value string) string {
	if value == "" {
		return "-"
	}
	return value
}
