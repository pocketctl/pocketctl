package agentcontrol

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/platform"
	gops "github.com/shirou/gopsutil/v3/process"
)

// A launcher keeps its lease and forwards the TUI socket for the lifetime of the
// foreground child. Agent-control availability affects only per-request proof.
func (l CodexLauncher) runBridgedTUI(result AcquireResult, plan CodexLaunchPlan, spec ExecSpec) error {
	path, ok := strings.CutPrefix(result.RemoteURI, "unix://")
	if !ok || !filepath.IsAbs(path) {
		return l.Execute(spec)
	}
	uri := TUIBridgeURI(result.RemoteURI, result.LeaseID)
	if uri == "" {
		return l.Execute(spec)
	}
	name := strings.TrimPrefix(uri, "unix://")
	var child int
	var birth string
	ready := make(chan struct{})
	authorize := func(pid int) bool {
		<-ready
		current, err := platform.ProcessStartIdentity(child)
		return err == nil && birth != "" && current == birth && verifiedTUIProcess(spec.Path, uri, child, pid)
	}
	observer := NewAgentClient("", AgentCodex)
	bridge, err := codexapp.StartTUIBridge(name, path, authorize, func(pid int) func(string, json.RawMessage) func(json.RawMessage) {
		identity, _ := platform.ProcessStartIdentity(pid)
		return tuiConnectionRequests(result.ResolvedSessionID, func(method string, params json.RawMessage, cwd string) func(json.RawMessage) {
			var release func()
			if method == codexapp.TUIObservationLost {
				release = beginTUIObservationLoss(result.RemoteURI)
			}
			done := observer.beginTUIObservation(TUIObservation{LeaseID: result.LeaseID, Generation: result.Generation, PeerPID: pid, PeerBirth: identity, URI: uri, ThreadCWD: cwd, Method: method, Params: params})
			if done == nil && release == nil {
				release = beginTUIObservationLoss(result.RemoteURI)
			}
			if release == nil {
				return done
			}
			return func(reply json.RawMessage) {
				defer release()
				if done != nil {
					done(reply)
				}
			}
		})
	})
	if err != nil {
		return l.Execute(spec)
	}
	defer bridge.Close()
	cmd := exec.Command(spec.Path, plan.ManagedArgs(uri)...)
	cmd.Dir, cmd.Env = spec.Dir, spec.Env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		close(ready)
		return err
	}
	child = cmd.Process.Pid
	birth, _ = platform.ProcessStartIdentity(child)
	close(ready)
	stopSignals := watchTUISignals(cmd.Process)
	defer stopSignals()
	return cmd.Wait()
}

func tuiConnectionRequests(resume string, observe func(string, json.RawMessage, string) func(json.RawMessage)) func(string, json.RawMessage) func(json.RawMessage) {
	var mu sync.Mutex
	threads := map[string]string{}
	var coverage uint64
	type resumeState struct {
		count     int
		ambiguous bool
	}
	resuming := map[string]*resumeState{}
	return func(method string, params json.RawMessage) func(json.RawMessage) {
		var request struct {
			ThreadID string `json:"threadId"`
		}
		_ = json.Unmarshal(params, &request)
		switch method {
		case codexapp.TUIObservationLost:
			mu.Lock()
			clear(threads)
			coverage++
			mu.Unlock()
			return observe(method, json.RawMessage(`{}`), "")
		case "thread/start", "thread/resume", "thread/fork":
			mu.Lock()
			epoch := coverage
			mu.Unlock()
			var pending *resumeState
			var fence func(json.RawMessage)
			if method == "thread/resume" && request.ThreadID != "" {
				mu.Lock()
				previous := threads[request.ThreadID] != ""
				delete(threads, request.ThreadID)
				pending = resuming[request.ThreadID]
				if pending == nil {
					pending = &resumeState{}
					resuming[request.ThreadID] = pending
				} else {
					pending.ambiguous = true
				}
				pending.count++
				needsFence := previous || pending.count > 1
				mu.Unlock()
				if needsFence {
					target, _ := json.Marshal(request)
					fence = observe(method, target, "")
				}
			}
			return func(raw json.RawMessage) {
				if fence != nil {
					fence(raw)
				}
				mu.Lock()
				defer mu.Unlock()
				if pending != nil {
					pending.count--
					if pending.count == 0 {
						delete(resuming, request.ThreadID)
					}
					if pending.ambiguous {
						return
					}
				}

				var reply struct {
					Thread struct {
						ID        string `json:"id"`
						Ephemeral bool   `json:"ephemeral"`
						CWD       string `json:"cwd"`
					} `json:"thread"`
				}
				if epoch != coverage || json.Unmarshal(raw, &reply) != nil || reply.Thread.ID == "" {
					return
				}
				if method == "thread/resume" && request.ThreadID != reply.Thread.ID {
					return
				}
				if resume != "" && resume != reply.Thread.ID {
					return
				}
				delete(threads, reply.Thread.ID)
				if len(threads) < 1024 && !reply.Thread.Ephemeral && filepath.IsAbs(reply.Thread.CWD) && ordinaryTUIThread(params, reply.Thread.CWD) {
					threads[reply.Thread.ID] = reply.Thread.CWD
				}
			}
		case "turn/start", "turn/startIfIdle", "turn/steer", "thread/inject_items", "thread/queue/add", "thread/queue/update":
			mu.Lock()
			cwd := threads[request.ThreadID]
			mu.Unlock()
			return observe(method, params, cwd)
		}
		return nil
	}
}

// Admit the executed binary or the native executable in the configured npm
// package, with the exact private URI and direct launcher/wrapper ancestry.
func verifiedTUIProcess(binary, uri string, child, peer int) bool {
	if child <= 0 || peer <= 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	process, err := platform.InspectProcess(ctx, peer)
	if err != nil {
		return false
	}
	if !hasRemoteURI(process.Args, uri) {
		return false
	}
	if child == peer && sameTUIFile(binary, process.Executable) {
		return true
	}
	entry, err := filepath.EvalSymlinks(binary)
	if err != nil || !strings.HasSuffix(entry, "/@openai/codex/bin/codex.js") {
		return false
	}
	if child != peer && parentPID(peer) != child {
		return false
	}
	pkg := filepath.Dir(filepath.Dir(entry))
	arch := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[runtime.GOARCH]
	system := map[string]string{"linux": "unknown-linux-musl", "darwin": "apple-darwin"}[runtime.GOOS]
	if system == "" || arch == "" {
		return false
	}
	pkgName := "codex-" + runtime.GOOS + "-" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	for _, vendor := range []string{filepath.Join(pkg, "vendor"), filepath.Join(pkg, "node_modules", "@openai", pkgName, "vendor"), filepath.Join(filepath.Dir(pkg), pkgName, "vendor")} {
		for _, subdir := range []string{"bin", "codex"} {
			if sameTUIFile(filepath.Join(vendor, arch+"-"+system, subdir, "codex"), process.Executable) {
				return true
			}
		}
	}
	return false
}
func parentPID(pid int) int {
	p := gops.Process{Pid: int32(pid)}
	parent, err := p.Ppid()
	if err != nil {
		return 0
	}
	return int(parent)
}
func hasRemoteURI(args []string, uri string) bool {
	for i, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "--remote" && i+1 < len(args) && args[i+1] == uri {
			return true
		}
	}
	return false
}

func ValidateTUISender(pid int, req TUIObservation, binary string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	sender, err := platform.InspectProcess(context.Background(), pid)
	if err != nil || !sameTUIFile(sender.Executable, exe) {
		return fmt.Errorf("unverified TUI launcher executable")
	}
	birth, err := platform.ProcessStartIdentity(req.PeerPID)
	if err != nil || birth != req.PeerBirth || birth == "" {
		return fmt.Errorf("unverified native TUI peer")
	}
	parent := parentPID(req.PeerPID)
	child := req.PeerPID
	if parent != pid {
		if parent <= 0 || parentPID(parent) != pid {
			return fmt.Errorf("unverified native TUI parent")
		}
		child = parent
	}
	if !verifiedTUIProcess(binary, req.URI, child, req.PeerPID) {
		return fmt.Errorf("unverified native TUI executable")
	}
	after, err := platform.ProcessStartIdentity(req.PeerPID)
	if err != nil || after != birth {
		return fmt.Errorf("native TUI identity changed")
	}
	return nil
}

func sameTUIFile(a, b string) bool {
	sa, ea := os.Stat(a)
	sb, eb := os.Stat(b)
	return ea == nil && eb == nil && os.SameFile(sa, sb)
}

// Keep the per-lease basename at most as long as the shortest upstream name.
// This matters on Darwin where a valid upstream path can use all 104 bytes.
func TUIBridgeURI(upstream, leaseID string) string {
	path, ok := strings.CutPrefix(upstream, "unix://")
	if !ok || leaseID == "" || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return ""
	}
	name := filepath.Base(path)
	digest := sha256.Sum256([]byte(upstream + "\x00" + leaseID))
	token := base64.RawURLEncoding.EncodeToString(digest[:])
	if m := pocketctlCodexSocketName.FindStringSubmatch(name); m != nil {
		name = "t" + m[1] + m[2] + token[:9]
	} else if legacyPocketctlCodexSocketName.MatchString(name) {
		name = "t" + token[:9]
	} else {
		return ""
	}
	return "unix://" + filepath.Join(filepath.Dir(path), name)
}

// Thread setup can load explicit history, plugins, dynamic tools or instructions.
// A thread obtained with such overrides cannot establish ordinary dialogue.
func ordinaryTUIThread(params json.RawMessage, cwd string) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(params, &fields) != nil {
		return false
	}
	for name, value := range fields {
		if string(value) == "null" {
			continue
		}
		switch name {
		case "threadId", "model", "modelProvider", "sandbox", "serviceTier", "personality", "approvalPolicy", "approvalsReviewer", "lastTurnId":
			var option string
			if json.Unmarshal(value, &option) != nil {
				return false
			}
		case "cwd":
			var path string
			if json.Unmarshal(value, &path) != nil || !sameTUIFile(cwd, path) {
				return false
			}
		case "ephemeral", "experimentalRawEvents", "persistExtendedHistory":
			if string(value) != "false" {
				return false
			}
		case "excludeTurns":
			if string(value) != "true" && string(value) != "false" {
				return false
			}
		case "config":
			var settings map[string]json.RawMessage
			if json.Unmarshal(value, &settings) != nil || len(settings) != 0 {
				return false
			}
		case "historyMode":
			if string(value) != `"paginated"` {
				return false
			}
		case "dynamicTools":
			if !stockTUITools(value) {
				return false
			}
		case "environments", "selectedCapabilityRoots", "runtimeWorkspaceRoots":
			var items []json.RawMessage
			if json.Unmarshal(value, &items) != nil || len(items) != 0 {
				return false
			}
		case "threadSource":
			if string(value) != `"user"` && string(value) != `"cli"` {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// Stock Codex advertises its six built-in task navigation tools on
// every interactive thread. Match their complete canonical schema, including
// descriptions; a same-named custom function must not qualify.
func stockTUITools(raw json.RawMessage) bool {
	var tools []any
	if json.Unmarshal(raw, &tools) != nil {
		return false
	}
	if len(tools) == 0 {
		return true
	}
	canonical, err := json.Marshal(tools)
	return err == nil && fmt.Sprintf("%x", sha256.Sum256(canonical)) == "7c9625092939acae77a432dd9c5e70382219a06826eac1727276be0336a7a49f"
}
