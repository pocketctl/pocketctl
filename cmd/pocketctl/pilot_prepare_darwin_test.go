package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

// No daemon, quota service, or native runtime. Only process-local test files.
func TestPilotPrepareAdmission(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cwd, home := filepath.Join(base, "empty"), filepath.Join(base, "home")
	for _, p := range []string{home, cwd} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	st, err := os.Stat(cwd)
	if err != nil {
		t.Fatal(err)
	}
	s := st.Sys().(*syscall.Stat_t)
	root := session.PilotRoot{Home: home, Cwd: cwd, Role: "review", Create: true, Workspace: fmt.Sprintf("h:%d:%d", s.Dev, s.Ino)}
	save := func(name string, x any) {
		t.Helper()
		raw, err := json.Marshal(x)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(base, name), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	save("manifest", session.PilotManifest{Account: "1", Host: "h", ModelPort: 21889, Roots: []session.PilotRoot{root}})
	t.Setenv("HOME", base)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	t.Setenv("POCKETCTL_PILOT_RUNTIME", filepath.Join(base, "manifest"))
	t.Setenv("POCKETCTL_PILOT_FILE", filepath.Join(base, "policy"))
	t.Setenv("POCKETCTL_PILOT_REMOTE_READ", "1")
	t.Setenv("POCKETCTL_PILOT_REMOTE_DISPATCH", "1")
	id := uuid.NewString()
	done := make(chan struct{})
	expiry := time.Now().Add(time.Minute).UnixMilli()
	c := protocol.ClientMessage{Type: "session_create", Cwd: cwd, Agent: "codex", RequestID: id, PilotConnection: "link", PilotDisconnect: done, QuotaGrant: &protocol.QuotaGrant{ReservationID: "r", Operation: "create", ExpiresAt: expiry}}
	grant := map[string]any{"revision": "a", "expires": expiry, "hosts": []string{"h"}, "sources": []string{"daemon"}, "prepare": map[string]string{"host": "h", "cwd": cwd, "request": id}}
	policy := func(allow ...string) { grant["allow"] = allow; save("policy", map[string]any{"1": grant}) }
	ctx := context.Background()
	ready := func(msg protocol.ClientMessage, want bool) {
		t.Helper()
		_, ok := prepareEmptyReview(ctx, &msg)
		if ok != want {
			t.Errorf("admission = %v want %v", ok, want)
		}
		if ok && (msg.Permission == nil || msg.Permission.SandboxMode != "read-only" || msg.CodexHomeID != root.HomeID()) {
			t.Fatal("wrong profile")
		}
	}
	policy("review")
	ready(c, false)
	policy("review", "review.prepare", "review.dispatch")
	ready(c, false)
	policy("review", "review.prepare")
	ready(c, true)
	for _, typ := range []string{"user_message", "approval_response", "session_resume", "session_create"} {
		if _, ok := pilotDispatch(ctx, nil, protocol.ClientMessage{Type: typ}); ok {
			t.Fatal(typ)
		}
	}
	for _, change := range []func(*protocol.ClientMessage){
		func(m *protocol.ClientMessage) { m.Prompt = "x" }, func(m *protocol.ClientMessage) { m.RequestID = uuid.NewString() },
		func(m *protocol.ClientMessage) { m.QuotaGrant = nil }, func(m *protocol.ClientMessage) { m.PilotConnection = "" }, func(m *protocol.ClientMessage) { m.Force = true },
	} {
		bad := c
		change(&bad)
		ready(bad, false)
	}
	if err := os.WriteFile(filepath.Join(cwd, ".hidden"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	ready(c, false)
	if err := os.Remove(filepath.Join(cwd, ".hidden")); err != nil {
		t.Fatal(err)
	}
	grant["expires"] = time.Now().UnixMilli()
	policy("review", "review.prepare")
	ready(c, false)
	grant["expires"] = expiry
	policy("review", "review.prepare")
	close(done)
	ready(c, false)
	c.PilotConnection = "replacement"
	c.PilotDisconnect = make(chan struct{})
	delete(grant, "prepare")
	policy("review")
	ready(c, false)
	if !root.Current() {
		t.Fatal("revoking preparation invalidated the runtime manifest")
	}
}
