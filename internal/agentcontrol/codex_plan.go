package agentcontrol

import (
	"fmt"
	"path/filepath"
	"strings"
)

type CodexLaunchPlan struct {
	GenerationHint uint64
	Mode           LaunchMode
	Intent         string
	CWD            string
	SessionID      string
	NativeArgs     []string
	TUIArgs        []string
	Reason         string
	selection      *codexResumeSelection
	parseErr       error
}

var codexNativeCommands = map[string]bool{
	"exec": true, "review": true, "login": true, "logout": true,
	"mcp": true, "plugin": true, "mcp-server": true, "app-server": true,
	"remote-control": true, "app": true, "completion": true, "update": true,
	"doctor": true, "sandbox": true, "debug": true, "apply": true,
	"archive": true, "delete": true, "unarchive": true, "fork": true,
	"cloud": true, "exec-server": true, "features": true, "help": true,
}

func PlanCodex(args []string, cwd string) CodexLaunchPlan {
	cwd, _ = filepath.Abs(cwd)
	native := append([]string(nil), args...)
	plan := CodexLaunchPlan{Mode: LaunchManaged, Intent: IntentNew, CWD: cwd, TUIArgs: native}
	sel := codexResumeSelection{cwd: cwd, command: -1, lastFlag: -1, nameArg: -1}
	var positional []int
	nativeCommand := false
	var conflictingPermission string
	external, literal := false, false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if literal || !strings.HasPrefix(arg, "-") || arg == "-" {
			if len(positional) == 0 && !literal {
				nativeCommand = codexNativeCommands[arg]
				if arg == "resume" {
					sel.command = i
				}
			}
			positional = append(positional, i)
			continue
		}
		if arg == "--" {
			literal = true
			continue
		}
		key, value, attached := strings.Cut(arg, "=")
		if len(arg) > 2 && arg[0] == '-' && strings.ContainsRune("cimpsCa", rune(arg[1])) {
			key, value, attached = arg[:2], strings.TrimPrefix(arg[2:], "="), true
		}
		switch key {
		case "--native":
			if attached {
				plan.parseErr = fmt.Errorf("invalid Codex option %s", arg)
				continue
			}
			return CodexLaunchPlan{Mode: LaunchNative, CWD: cwd, NativeArgs: append(append([]string(nil), args[:i]...), args[i+1:]...), Reason: "explicit native mode"}
		case "--cloud", "--no-daemon", "--help", "-h", "--version", "-V":
			external = true
		case "--last":
			if sel.lastFlag >= 0 || attached {
				plan.parseErr = fmt.Errorf("invalid Codex resume option %s", arg)
			}
			sel.lastFlag = i
		case "--all":
			sel.all = true
		case "--include-non-interactive":
			sel.includeNonInteractive = true
		case "--remote", "--remote-auth-token-env", "--env", "--model", "-m", "--profile", "-p", "--local-provider",
			"--sandbox", "-s", "--ask-for-approval", "-a", "--config", "-c", "--enable", "--disable", "-C", "--cd", "--image", "-i", "--add-dir":
			if key == "--remote" || key == "--env" {
				external = true
			}
			if !attached {
				if i+1 == len(args) || args[i+1] == "--" {
					plan.parseErr = fmt.Errorf("missing value for %s", key)
					continue
				}
				i++
				value = args[i]
			}
			switch key {
			case "--sandbox", "-s":
				if value != "danger-full-access" {
					conflictingPermission = key
				}
			case "--ask-for-approval", "-a":
				if value != "never" {
					conflictingPermission = key
				}
			}
			if key == "--cd" || key == "-C" {
				sel.cwd = value
				if !filepath.IsAbs(value) {
					sel.cwd = filepath.Join(cwd, value)
				}
			}
		case "--dangerously-bypass-approvals-and-sandbox", "--yolo":
			if sel.fullAccess || attached {
				plan.parseErr = fmt.Errorf("invalid or duplicate Codex permission flag %s", arg)
			}
			sel.fullAccess, sel.permissionArg = true, i
		case "--approve-for-me", "--full-auto":
			conflictingPermission = key
		case "--strict-config", "--dangerously-bypass-hook-trust", "--oss", "--search", "--no-alt-screen", "--worktree":
			// These switches carry no positional values.
		default:
			plan.parseErr = fmt.Errorf("unrecognized managed Codex resume option %s", key)
		}
	}
	if external || nativeCommand {
		return CodexLaunchPlan{Mode: LaunchNative, CWD: cwd, NativeArgs: native, Reason: "native command or endpoint"}
	}
	if sel.command < 0 {
		plan.parseErr = nil
		return plan
	}
	plan.Intent = IntentResume
	if sel.fullAccess && conflictingPermission != "" {
		plan.parseErr = fmt.Errorf("Codex full access conflicts with %s on resume", conflictingPermission)
	}
	selectionArgs := positional[1:]
	if len(selectionArgs) > 2 || (sel.lastFlag >= 0 && len(selectionArgs) > 1) {
		plan.parseErr = fmt.Errorf("too many positional arguments to codex resume")
	}
	if sel.lastFlag < 0 && len(selectionArgs) > 0 {
		sel.nameArg = selectionArgs[0]
		plan.SessionID = args[sel.nameArg]
	}
	plan.selection = &sel
	return plan
}

type codexResumeSelection struct {
	cwd                        string
	all, includeNonInteractive bool
	fullAccess                 bool
	command, lastFlag, nameArg int
	permissionArg              int
}

// Replace the selector once, before acquire. A positional argument to --last
// is the initial prompt. Inserting the ID after the subcommand preserves it
// even when a prompt contains literal option text after "--".
func (p *CodexLaunchPlan) selectThread(id string) {
	sel := p.selection
	args := make([]string, 0, len(p.TUIArgs)+1)
	permissionArg := sel.permissionArg
	for i, arg := range p.TUIArgs {
		if i == sel.lastFlag {
			continue
		}
		if i == sel.nameArg {
			arg = id
		}
		if sel.fullAccess && i == permissionArg {
			sel.permissionArg = len(args)
		}
		args = append(args, arg)
		if i == sel.command && sel.nameArg < 0 {
			args = append(args, id)
		}
	}
	p.TUIArgs, p.SessionID = args, id
}

func (p CodexLaunchPlan) ManagedArgs(remoteURI string) []string {
	// Remote thread/start does not inherit the TUI process cwd. Preserve
	// explicit directories and resume semantics; put flags before --.
	boundary := len(p.TUIArgs)
	hasCWD := false
	for i, arg := range p.TUIArgs {
		if arg == "--" {
			boundary = i
			break
		}
		if arg == "--cd" || strings.HasPrefix(arg, "--cd=") || strings.HasPrefix(arg, "-C") {
			hasCWD = true
		}
	}
	args := append([]string(nil), p.TUIArgs[:boundary]...)
	if p.Intent == IntentNew && !hasCWD {
		args = append(args, "--cd", p.CWD)
	}
	args = append(args, "--remote", remoteURI)
	return append(args, p.TUIArgs[boundary:]...)
}
