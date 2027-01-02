package session

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// A pipe models the native peer; no daemon, real thread, or model is started.
func TestPilotReviewerWitness(t *testing.T) {
	for _, scenario := range []string{"success", "revoked-at-write", "lost-initializer", "reused-thread", "shared-runtime"} {
		t.Run(scenario, func(t *testing.T) {
			base, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			home, cwd := filepath.Join(base, "home"), filepath.Join(base, "cwd")
			for _, p := range []string{home, cwd} {
				if err := os.Mkdir(p, 0700); err != nil {
					t.Fatal(err)
				}
			}
			root := PilotRoot{Role: "review", Home: home, Cwd: cwd, Workspace: pilotWorkspace("h", cwd), Create: true}
			path := filepath.Join(base, "manifest")
			raw, err := json.Marshal(PilotManifest{Host: "h", Account: "1", ModelPort: 21889, Roots: []PilotRoot{root}})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, raw, 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("POCKETCTL_PILOT_RUNTIME", path)
			sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
			c := newVerifiedTestCodexCoordinator(sm)
			local, peer := net.Pipe()
			defer peer.Close()
			client := codexapp.NewStdioClient(local, local)
			defer client.Close()
			c.runtime = &codexAppServerRuntime{Client: client, PrivateStdio: scenario != "shared-runtime", pilot: &root}
			c.generation = 1
			c.statePath = filepath.Join(base, "state")
			b := newCodexAppServerBackend(sm, c, client, 1)
			if scenario == "reused-thread" {
				c.markSubscribed("fixture")
			}
			type frame struct {
				ID     int
				Method string
				Params map[string]any
			}
			frames := make(chan frame, 4)
			go func() {
				defer close(frames)
				defer peer.Close()
				reader := json.NewDecoder(peer)
				for {
					var f frame
					if reader.Decode(&f) != nil {
						return
					}
					frames <- f
					if scenario == "lost-initializer" && f.Method == "thread/inject_items" {
						return
					}
					if json.NewEncoder(peer).Encode(map[string]any{"id": f.ID, "result": map[string]any{"thread": map[string]string{"id": "fixture"}}}) != nil {
						return
					}
				}
			}()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			checks := 0
			live := true
			ctx = PilotContext(ctx, root, func() bool { checks++; return live && (scenario != "revoked-at-write" || checks == 1) })
			id, err := b.Start(ctx, protocol.SessionConfig{Agent: "codex", Cwd: cwd, Permission: &protocol.PermissionConfig{SandboxMode: "read-only", ApprovalPolicy: "on-request"}})
			live = false
			client.Close()
			var calls []frame
			for f := range frames {
				calls = append(calls, f)
			}
			if scenario != "success" {
				if err == nil || b.freshReviewer.Load() {
					t.Fatal("unexpected empty reviewer")
				}
				if scenario == "lost-initializer" && !errors.Is(err, errNativeSessionCreateUncertain) {
					t.Fatal("lost response must not allow a retry")
				}
				if (scenario == "revoked-at-write" || scenario == "shared-runtime") && len(calls) != 0 {
					t.Fatal("unauthorized native write")
				}
				if scenario == "reused-thread" && len(calls) != 1 {
					t.Fatal("initialized an existing thread")
				}
				return
			}
			if err != nil || id != "fixture" || len(calls) != 2 || calls[0].Method != "thread/start" || calls[1].Method != "thread/inject_items" {
				t.Fatalf("calls=%d err=%v", len(calls), err)
			}
			params := calls[0].Params
			if params["approvalPolicy"] != "never" || params["sandbox"] != "read-only" || params["cwd"] != cwd || params["dynamicTools"] != nil {
				t.Fatal("wrong native configuration")
			}
			sm.sessions[id] = &ProcessState{SessionID: id, Backend: b}
			if !sm.FreshPilotReviewer(id) {
				t.Fatal("revoking preparation cleared the witness")
			}
			sm.sessions[id].Backend = newCodexAppServerBackend(sm, c, client, 1)
			if sm.FreshPilotReviewer(id) {
				t.Fatal("reconstruction inherited witness")
			}
		})
	}
}
