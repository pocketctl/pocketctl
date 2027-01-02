//go:build darwin || linux

package main

import (
	"context"
	"crypto/hmac"
	"encoding/hex"
	"encoding/json"
	"os"
	"strconv"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/workspacelite"
)

type wireReviewPeer struct {
	Host                                  string `json:"daemon_id"`
	Session                               string `json:"session_id"`
	Row, Revision, Connection, Generation string
}

func (p wireReviewPeer) peer() workspacelite.ReviewPeer {
	return workspacelite.ReviewPeer{DaemonID: p.Host, SessionID: p.Session, Row: p.Row, Revision: p.Revision, Connection: p.Connection, Generation: p.Generation}
}

type reviewEnvelope struct {
	Link string
	Pin  struct {
		User           int64
		Request        string `json:"request_id"`
		Digest         string `json:"preview_sha256"`
		Version, Grant string
		Source, Target wireReviewPeer
		Expires        int64
	}
}

func remoteReviewContext(ctx context.Context, sm *session.SessionManager, cmd protocol.ClientMessage) (context.Context, bool) {
	var packet reviewEnvelope
	if os.Getenv("POCKETCTL_PILOT_REMOTE_DISPATCH") != "1" || len(cmd.PilotProbe) > 8192 || json.Unmarshal([]byte(cmd.PilotProbe), &packet) != nil || packet.Link == "" || cmd.PilotConnection != packet.Link || cmd.PilotDisconnect == nil || cmd.PilotAuthorize == nil {
		return ctx, false
	}
	p := packet.Pin
	user := strconv.FormatInt(p.User, 10)
	s, t := p.Source, p.Target
	if p.Request != cmd.RequestID || p.Request != cmd.MsgID || cmd.SessionID != t.Session || t.Revision == "" || s.Revision == "" || p.User <= 0 || p.Grant == "" {
		return ctx, false
	}
	challenge := probeChallenge{User: user, Host: t.Host, Session: t.Session, Revision: p.Grant, Generation: t.Generation, Connection: t.Connection, Expires: p.Expires, Source: "daemon", Row: t.Row}
	b, ok := readProbeBinding(challenge)
	key, err := hex.DecodeString(b.Key)
	verify := func() bool {
		return hmac.Equal([]byte(cmd.PilotMAC), []byte(probeSign(key, "delivery", cmd.RequestID, cmd.PilotProbe)))
	}
	if !ok || err != nil || len(key) != 32 || !verify() {
		return ctx, false
	}
	proof := inspectManagedSession(sm, sm.PilotCwdPolicy(), t.Host, t.Session)
	if proof == nil || !proof.Idle || proof.Role != "review" || proof.Source != "daemon" || proof.Sandbox != "read-only" || proof.Approval != "never" || proof.Mutable || proof.Generation != t.Generation {
		return ctx, false
	}
	root, generation, ok := sm.PilotRuntime(t.Session)
	if !ok || generation != t.Generation || root.Role != "review" || root.Workspace != proof.Workspace {
		return ctx, false
	}
	permit := workspacelite.ReviewPermit{User: user, RequestID: p.Request, PreviewSHA256: p.Digest, Version: p.Version, Expires: p.Expires, Source: s.peer(), Target: t.peer()}
	gate := workspacelite.ReviewGate{Journal: os.Getenv("POCKETCTL_PILOT_REVIEW_JOURNAL")}
	gate.Disconnect = cmd.PilotDisconnect
	gate.Authorize = func(limit context.Context, _ workspacelite.ReviewPermit, nonce string) bool {
		material := cmd.PilotProbe + "\n" + nonce
		received := cmd.PilotAuthorize(limit, nonce, probeSign(key, "consume", p.Request, material))
		return limit.Err() == nil && hmac.Equal([]byte(received), []byte(probeSign(key, "permit", p.Request, material)))
	}
	gate.Live = func() (workspacelite.ReviewState, bool) {
		var state workspacelite.ReviewState
		select {
		case <-cmd.PilotDisconnect:
			return state, false
		default:
		}
		current, ok := readProbeBinding(challenge)
		m, err := session.ReadPilotManifest()
		if err != nil || m.Host != t.Host || m.Account != user || !ok || current != b || os.Getenv("POCKETCTL_PILOT_REMOTE_DISPATCH") != "1" {
			return state, false
		}
		for _, a := range []string{"host.inspect", "review", "review.dispatch"} {
			ticket := pilotTicket{User: user, Host: t.Host, Revision: p.Grant, Request: p.Request, Source: "daemon", Expires: p.Expires, Action: a}
			if !ticket.live() {
				return state, false
			}
		}
		live, gen, valid := sm.PilotRuntime(t.Session)
		if !valid || gen != generation || root != live {
			return state, false
		}
		empty := sm.FreshPilotReviewer(t.Session)
		return workspacelite.ReviewState{User: user, Source: s.peer(), Target: t.peer(), TargetRoot: root.Cwd, TargetWorkspace: root.Workspace,
			Dispatch: true, Managed: valid, Idle: proof.Idle && empty, Empty: empty, ReadOnly: live.Role == "review" && !proof.Mutable}, true
	}
	if _, ok := gate.Live(); !ok {
		return ctx, false
	}
	return session.PilotReviewContext(ctx, root, time.UnixMilli(p.Expires), func(limit context.Context) bool {
		return gate.ConsumeRemote(limit, permit, cmd.Content, verify) == nil
	}), true
}

// Local provisioning must pre-authorize one exact empty review root. The
// ordinary session_create path still claims the Relay quota reservation.
func prepareEmptyReview(ctx context.Context, c *protocol.ClientMessage) (context.Context, bool) {
	if c.Type != "session_create" || c.PilotConnection == "" || c.PilotDisconnect == nil || c.QuotaGrant == nil || c.Agent != "codex" || c.RequestID == "" || c.Prompt != "" || c.Permission != nil || c.AutoCreateDir || c.Force || c.Worktree || c.ForkFrom != "" || c.CodexHomeID != "" || c.Model != "" || c.Effort != "" {
		return ctx, false
	}
	m, err := session.ReadPilotManifest()
	if err != nil || len(m.Roots) != 1 {
		return ctx, false
	}
	root := m.Roots[0]
	if root.Role != "review" || !root.Create || root.Cwd != c.Cwd || root.HomeID() == "" {
		return ctx, false
	}
	id := c.RequestID
	disconnect := c.PilotDisconnect
	quota := *c.QuotaGrant
	var revision string
	check := func() bool {
		select {
		case <-disconnect:
			return false
		default:
		}
		if quota.ReservationID == "" || quota.Operation != "create" || time.Now().UnixMilli() >= quota.ExpiresAt ||
			!root.Current() || !workspacelite.EmptyReviewRoot(root.Cwd, m.Host, root.Workspace) ||
			os.Getenv("POCKETCTL_PILOT_REMOTE_READ") != "1" || os.Getenv("POCKETCTL_PILOT_REMOTE_DISPATCH") != "1" {
			return false
		}
		raw, e := os.ReadFile(os.Getenv("POCKETCTL_PILOT_FILE"))
		var policy map[string]struct {
			Revision string
			Allow    []string
			Expires  int64
			Prepare  struct{ Host, Cwd, Request string }
		}
		if e != nil || json.Unmarshal(raw, &policy) != nil {
			return false
		}
		r := policy[m.Account]
		if revision != "" && revision != r.Revision {
			return false
		}
		for _, action := range r.Allow {
			switch action {
			case "review.prepare", "review", "host.inspect", "board.read", "handoff.read", "continuity.read":
			default:
				return false
			}
		}
		if r.Prepare.Host != m.Host || r.Prepare.Cwd != root.Cwd || r.Prepare.Request != id {
			return false
		}
		t := pilotTicket{User: m.Account, Host: m.Host, Request: id, Revision: r.Revision, Source: "daemon", Action: "review.prepare", Expires: r.Expires}
		if !t.live() {
			return false
		}
		t.Action = "review"
		if !t.live() {
			return false
		}
		if revision == "" {
			revision = r.Revision
		}
		return true
	}
	if !check() {
		return ctx, false
	}
	c.Permission = &protocol.PermissionConfig{Agent: "codex", Preset: "custom", ApprovalPolicy: "on-request", SandboxMode: "read-only"}
	c.CodexHomeID = root.HomeID()
	return session.PilotContext(ctx, root, check), true
}
