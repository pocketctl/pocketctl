//go:build darwin || linux

package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/workspacelite"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// These independently provisioned bindings never travel inside a command.
// Enrollment identifies the exact pre-authorized path set, not a pathname.
type probeBinding struct {
	User, Host, Session, Row, Revision, Source, Generation, Enrollment, Key string
	Expires                                                                 int64
}
type probeChallenge struct {
	User, Host, Session, Row, Revision, Source, Generation, Enrollment, Connection string
	Expires                                                                        int64
}

func probeSign(key []byte, domain, id, data string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(domain + "\n" + id + "\n" + data))
	return hex.EncodeToString(mac.Sum(nil))
}
func readProbeBinding(c probeChallenge) (b probeBinding, ok bool) {
	path := os.Getenv("POCKETCTL_PILOT_REMOTE_BINDINGS")
	if !privateWorkspacePath(path) || !privateWorkspacePath(filepath.Dir(path)) {
		return
	}
	var bindings []probeBinding
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 65536 || json.Unmarshal(raw, &bindings) != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, r := range bindings {
		if r.User != c.User || r.Host != c.Host || r.Session != c.Session {
			continue
		}
		if !remoteLifetimeOK(now, r.Expires) || ok || r.Generation == "" || r.Revision == "" || r.Row == "" || r.Source != c.Source || r.Row != c.Row || r.Revision != c.Revision || r.Generation != c.Generation || r.Enrollment != c.Enrollment || c.Expires > r.Expires || now >= c.Expires || c.Expires > now+5000 {
			return probeBinding{}, false
		}
		b, ok = r, true
	}
	return
}

func remoteReader(sm *session.SessionManager, host, user string) func(context.Context, protocol.ClientMessage) any {
	var mu sync.Mutex
	seen := map[string]int64{}
	return func(ctx context.Context, cmd protocol.ClientMessage) any {
		mu.Lock()
		defer mu.Unlock()
		id := cmd.RequestID
		parsed, err := uuid.Parse(id)
		var c probeChallenge
		if err != nil || parsed.String() != id || cmd.Type != protocol.PilotHostCheck || len(cmd.PilotProbe) > 4096 || json.Unmarshal([]byte(cmd.PilotProbe), &c) != nil ||
			c.Session != cmd.SessionID || c.Session == "" || c.User != user || c.Host != host || c.Connection == "" || os.Getenv("POCKETCTL_PILOT_REMOTE_READ") != "1" {
			return nil
		}
		b, ok := readProbeBinding(c)
		key, err := hex.DecodeString(b.Key)
		if !ok || err != nil || len(key) != 32 || !hmac.Equal([]byte(cmd.PilotMAC), []byte(probeSign(key, "request", id, cmd.PilotProbe))) {
			return nil
		}
		now := time.Now().UnixMilli()
		for k, t := range seen {
			if now >= t {
				delete(seen, k)
			}
		}
		if seen[id] != 0 || len(seen) >= 128 {
			return nil
		}
		seen[id] = c.Expires
		t := pilotTicket{User: user, Host: host, Origin: c.Session, OriginRow: c.Row, OriginGeneration: c.Generation, Revision: c.Revision, Source: c.Source, Request: id, Action: "host.inspect", Expires: c.Expires}
		live := func() bool {
			current, valid := readProbeBinding(c)
			grant := t
			grant.Action = "review"
			return ctx.Err() == nil && valid && current == b && t.live() && grant.live()
		}
		if !live() {
			return nil
		}
		sample := func() *inspection { return inspectManagedSession(sm, sm.PilotCwdPolicy(), host, c.Session) }
		proof := sample()
		if proof == nil || proof.Mutable || proof.Generation != c.Generation || proof.Source != c.Source || (proof.Role != "source" && proof.Role != "review") {
			return nil
		}
		var snapshot any
		if c.Enrollment != "" {
			if proof.Role != "source" {
				return nil
			}
			enrolled, err := readReviewEnrollment(t, c.Enrollment)
			if err != nil || enrolled.Workspace != proof.Workspace {
				return nil
			}
			valid := func() bool {
				if !live() {
					return false
				}
				if _, err := readReviewEnrollment(t, c.Enrollment); err != nil {
					return false
				}
				current := sample()
				return current != nil && *current == *proof
			}
			packet, err := workspacelite.SampleFiles(ctx, workspacelite.FileScope{Host: host, Root: proof.Cwd, Workspace: proof.Workspace, Base: enrolled.Base, Preview: false}, valid)
			if err != nil || len(packet.Text) != 0 {
				return nil
			}
			snapshot = packet
		}
		final := sample()
		if final == nil || *final != *proof || !live() {
			return nil
		}
		result := map[string]any{"observation": proof, "files": snapshot}
		if cmd.PilotConnection != "" && os.Getenv("POCKETCTL_PILOT_REMOTE_DISPATCH") == "1" {
			dispatch := t
			dispatch.Action = "review.dispatch"
			if dispatch.live() {
				result["challenge"] = true
				result["link"] = cmd.PilotConnection
				result["empty"] = sm.FreshPilotReviewer(c.Session) && workspacelite.EmptyReviewRoot(proof.Cwd, host, proof.Workspace)
			}
		}
		payload, err := json.Marshal(result)
		if err != nil || len(payload) > 16384 {
			return nil
		}
		return map[string]string{"type": "pilot_host_result_v1", "request_id": id, "pilot_probe": string(payload), "pilot_mac": probeSign(key, "response", id, cmd.PilotProbe+"\n"+string(payload))}
	}
}
