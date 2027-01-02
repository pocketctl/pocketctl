package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

// The opaque WS handle is useless without the Relay's private, one-use
// local file. Only the local pilot daemon opts in. Browser properties are
// stripped by the Router. A restart never recreates consumed handles.
type pilotTicket struct {
	FileVersion, FileGrant                                                                                                                            string
	Snapshot, Enrollment                                                                                                                              string
	Decision, Turn, Event, Attempt                                                                                                                    string
	User, Host, Revision, Action, Request, Session, Row, Source, Generation, Workspace, Mode, Origin, OriginRow, OriginGeneration, OriginSource, Body string
	Expires                                                                                                                                           int64
}

// Match the Relay's one-hour maximum remaining lifetime on every remote
// policy and binding read, including the final write fence.
func remoteLifetimeOK(now, expires int64) bool {
	return expires > now && expires <= now+time.Hour.Milliseconds()
}

func (t pilotTicket) live() bool {
	if time.Now().UnixMilli() >= t.Expires || t.Revision == "" || t.Request == "" {
		return false
	}
	data, err := os.ReadFile(os.Getenv("POCKETCTL_PILOT_FILE"))
	var g map[string]struct {
		Revision              string
		Hosts, Sources, Allow []string
		Expires               *int64
		Prepare               json.RawMessage
	}
	if err != nil || json.Unmarshal(data, &g) != nil {
		return false
	}
	p := g[t.User]
	if os.Getenv("POCKETCTL_PILOT_REMOTE_READ") == "1" &&
		(p.Expires == nil || !remoteLifetimeOK(time.Now().UnixMilli(), *p.Expires) || strings.TrimSpace(p.Revision) == "") {
		return false
	}
	// Removing only the capability or only the request mapping must not
	// allow a transition from preparation to dispatch.
	if t.Action == "review.dispatch" && (len(p.Prepare) > 0 || slices.Contains(p.Allow, "review.prepare")) {
		return false
	}
	if (p.Expires != nil && time.Now().UnixMilli() >= *p.Expires) || p.Revision != t.Revision || !slices.Contains(p.Hosts, t.Host) || !slices.Contains(p.Sources, t.Source) || !slices.Contains(p.Allow, t.Action) {
		return false
	}
	if t.Mode != "" {
		if t.Origin == "" || t.OriginRow == "" || !slices.Contains(p.Sources, t.OriginSource) || !slices.Contains(p.Allow, "handoff") || !slices.Contains(p.Allow, "message") {
			return false
		}
		if t.Mode != "execute" && (t.Mode != "review" || !slices.Contains(p.Allow, "review")) {
			return false
		}
	}
	return true
}

// Link creates the permanent claim without replacing an existing .used file.
// Only the winner may remove the source and read the claimed bytes. A crash
// between link and unlink leaves the claim in place across daemon restarts.
func claimPilotFile(path string) ([]byte, error) {
	used := path + ".used"
	if err := os.Link(path, used); err != nil {
		return nil, err
	}
	if err := os.Remove(path); err != nil {
		return nil, err
	}
	return os.ReadFile(used)
}

func consumePilotTicket(dir, handle string) (t pilotTicket, ok bool) {
	id, err := uuid.Parse(handle)
	if err != nil || id.String() != handle || !filepath.IsAbs(dir) {
		return
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0700 {
		return
	}
	raw, err := claimPilotFile(filepath.Join(dir, handle))
	if err != nil || json.Unmarshal(raw, &t) != nil {
		return
	}
	return t, t.live()
}
func (t pilotTicket) matchesDecision(c protocol.ClientMessage) bool {
	return t.Action == "approval" && t.Mode == "" && c.Type == "approval_response" && (t.Decision == "reject" || t.Decision == "cancel") &&
		c.Action == t.Decision && !c.Approved && t.Turn != "" && t.Turn == c.RequestTurnID &&
		t.Event == "approval_request:"+t.Request && t.Event == c.RequestEventKey && t.Request == c.RequestID &&
		t.Session == c.SessionID && t.Attempt != "" && t.Attempt == c.InteractionAttemptID
}

// A remote inspector has no writable ticket channel. Ordinary pilots stay loopback only.
func validPilotRelay(address string) bool {
	u, err := url.Parse(address)
	if err != nil || u.User != nil || u.Hostname() == "" || u.Fragment != "" || u.RawQuery != "" {
		return false
	}
	local := u.Scheme == "ws" && u.Hostname() == "127.0.0.1" && u.Port() != ""
	if os.Getenv("POCKETCTL_PILOT_REMOTE_READ") == "1" {
		return (local || u.Scheme == "wss") && os.Getenv("POCKETCTL_PILOT_TICKETS") == "" && os.Getenv("POCKETCTL_PILOT_INSPECT_SOCKET") == "" && filepath.IsAbs(os.Getenv("POCKETCTL_PILOT_REMOTE_BINDINGS"))
	}
	return local && os.Getenv("POCKETCTL_PILOT_TICKETS") != ""
}
func pilotDispatch(ctx context.Context, sm *session.SessionManager, c protocol.ClientMessage) (context.Context, bool) {
	if !session.PilotEnabled() {
		return ctx, c.PilotTicket == ""
	}
	switch c.Type {
	case "user_message", "session_create", "approval_response":
	case "replay", "get_session_meta", "list_commands", "list_invocations", "read_codex_rate_limits", "list_directory", "search_directory", "list_projects", "get_tool_output", "ping", "set_locale", "session_document_resolve", "session_sync_list", "session_create_result", "list_sessions", "list_daemons":
		return ctx, true
	default:
		return ctx, false
	}
	if os.Getenv("POCKETCTL_PILOT_REMOTE_READ") == "1" {
		if c.Type == "user_message" && c.PilotConnection != "" && c.PilotDisconnect != nil {
			return remoteReviewContext(ctx, sm, c)
		}
		return ctx, false
	}
	t, ok := consumePilotTicket(os.Getenv("POCKETCTL_PILOT_TICKETS"), c.PilotTicket)
	m, err := session.ReadPilotManifest()
	if !ok || err != nil || t.User != m.Account || t.Host != m.Host || t.Request != c.RequestID || t.Session != c.SessionID {
		return ctx, false
	}
	var root session.PilotRoot
	if c.Type == "session_create" {
		if t.Action != "resume" || t.Mode == "" || c.Agent != "codex" || c.Prompt != "" || c.AutoCreateDir || c.Worktree || c.Force || c.ForkFrom != "" || c.Permission == nil || c.Permission.DangerousBypass {
			return ctx, false
		}
		for _, r := range m.Roots {
			if r.Create && r.Role == t.Mode && r.Workspace == t.Workspace && r.Cwd == c.Cwd && r.HomeID() == c.CodexHomeID && c.CodexHomeID != "" {
				root = r
			}
		}
		if root.Cwd == "" || c.Permission.ApprovalPolicy != "on-request" || !(root.Role == "execute" && c.Permission.SandboxMode == "workspace-write" || root.Role == "review" && c.Permission.SandboxMode == "read-only") {
			return ctx, false
		}
	} else {
		if t.Row == "" || t.Generation == "" {
			return ctx, false
		}
		var generation string
		root, generation, ok = sm.PilotRuntime(c.SessionID)
		if !ok || generation != t.Generation || root.Workspace != t.Workspace {
			return ctx, false
		}
		if c.Type == "user_message" {
			sum := sha256.Sum256([]byte(c.Content))
			if t.Action != "message" || t.Body != hex.EncodeToString(sum[:]) || c.MsgID != t.Request || c.QueueDispatch || c.InvocationID != "" || c.RetryOfTurnID != "" || root.Role == "review" && t.Mode != "review" {
				return ctx, false
			}
		} else if !t.matchesDecision(c) || root.Role == "review" {
			return ctx, false
		}
		if t.Mode != "" && root.Role != t.Mode {
			return ctx, false
		}
	}
	check := func() bool {
		policy, err := session.ReadPilotManifest()
		if err != nil || policy.Account != t.User || policy.Host != t.Host || !t.live() || !root.Current() {
			return false
		}
		if !checkReviewFiles(sm, t) {
			return false
		}
		if t.Mode != "" {
			from, gen, ok := sm.PilotRuntime(t.Origin)
			if !ok || gen != t.OriginGeneration || from.Workspace == root.Workspace || t.Origin == t.Session {
				return false
			}
		}
		if t.Session != "" {
			current, gen, valid := sm.PilotRuntime(t.Session)
			if !valid || gen != t.Generation || current != root {
				return false
			}
		}
		return true
	}
	if t.Mode == "review" && t.Session != "" && !checkReviewWorkspace(ctx, sm, t) {
		return ctx, false
	}
	if !check() {
		return ctx, false
	}
	ctx = session.PilotContext(ctx, root, check)
	if c.Type == "approval_response" {
		ctx = session.PilotDecisionContext(ctx, t.Session, t.Request, t.Turn)
	}
	return ctx, true
}
