//go:build darwin || linux

package session

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// The native history reader, TUI and target server all use the supplied release.
// The proxy observes the official TUI reply separately from the real daemon acquire.
func TestInstalledCodexResumePickerAndLastTUI(t *testing.T) {
	const firstResumeThread = "019f0001-0000-7000-8000-000000000001"
	const secondResumeThread = "019f0001-0000-7000-8000-000000000002"
	binary := os.Getenv("POCKETCTL_TEST_CODEX_SELECTION")
	if binary == "" {
		t.Skip("set POCKETCTL_TEST_CODEX_SELECTION to a native release")
	}
	for _, tc := range []struct {
		name, input, want string
		args              []string
	}{
		{"picker", "2\n", firstResumeThread, []string{"--dangerously-bypass-approvals-and-sandbox", "resume"}},
		{name: "project-active"},
		{"project", "", firstResumeThread, []string{"resume", firstResumeThread, "follow-up from the official project TUI"}},
		{"last", "", secondResumeThread, []string{"resume", "--last", "follow-up from the official last TUI"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
			defer cancel()
			root, err := os.MkdirTemp("/tmp", "pctl-r-")
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(root)
			root, err = filepath.EvalSymlinks(root)
			if err != nil {
				t.Fatal(err)
			}
			home := filepath.Join(root, "home")
			project := filepath.Join(root, "repo")
			sessions := filepath.Join(home, "sessions", "2026", "01", "01")
			if err := os.MkdirAll(sessions, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(project, 0700); err != nil {
				t.Fatal(err)
			}
			env := []string{"HOME=" + root, "CODEX_HOME=" + home, "PATH=" + os.Getenv("PATH"), "TERM=xterm-256color", "LANG=en_US.UTF-8"}
			catalog, err := filepath.Abs("../../scripts/verification/codex-docker/models.json")
			if err != nil {
				t.Fatal(err)
			}
			marker := "follow-up from the official " + tc.name + " TUI"
			active := tc.name == "project-active"
			started := make(chan struct{}, 1)
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				if active {
					w.WriteHeader(200)
					w.(http.Flusher).Flush()
					select {
					case started <- struct{}{}:
					default:
					}
					select {
					case <-r.Context().Done():
					case <-ctx.Done():
					}
					return
				}
				item := map[string]any{"id": "msg_fixture", "type": "message", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]string{"type": "output_text", "text": "resume fixture completed"}}}
				for _, event := range []map[string]any{
					{"type": "response.created", "response": map[string]any{"id": "resp_fixture", "status": "in_progress", "output": []any{}}},
					{"type": "response.output_item.done", "output_index": 0, "item": item},
					{"type": "response.completed", "response": map[string]any{"id": "resp_fixture", "status": "completed", "output": []any{item}}},
				} {
					data, _ := json.Marshal(event)
					fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event["type"], data)
				}
			}))
			defer func() { cancel(); model.Close() }()
			config := fmt.Sprintf("model_provider='fixture'\nmodel='fixture'\nmodel_catalog_json=%q\ncheck_for_update_on_startup=false\n[model_providers.fixture]\nname='Loopback'\nbase_url=%q\nwire_api='responses'\nrequires_openai_auth=false\n[projects.%q]\ntrust_level='trusted'\n", catalog, model.URL+"/v1", project)
			if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
				t.Fatal(err)
			}
			for i, id := range []string{firstResumeThread, secondResumeThread} {
				when := time.Date(2026, 1, 1, i, 0, 0, 0, time.UTC)
				ts := when.Format(time.RFC3339)
				title := "isolated history " + id
				rows := []map[string]any{
					{"timestamp": ts, "type": "session_meta", "payload": map[string]any{"id": id, "timestamp": ts, "cwd": project, "originator": "codex_cli_rs", "cli_version": "0.174.0", "source": "cli", "model_provider": "fixture"}},
					{"timestamp": ts, "type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": []map[string]string{{"type": "input_text", "text": title}}}},
					{"timestamp": ts, "type": "event_msg", "payload": map[string]any{"type": "user_message", "message": title, "images": []string{}}},
				}
				var content bytes.Buffer
				for _, row := range rows {
					if err := json.NewEncoder(&content).Encode(row); err != nil {
						t.Fatal(err)
					}
				}
				path := filepath.Join(sessions, "rollout-"+when.Format("2006-01-02T15-04-05")+"-"+id+".jsonl")
				if err := os.WriteFile(path, content.Bytes(), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(path, when, when); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("HOME", root)
			t.Setenv("CODEX_HOME", home)
			t.Setenv("POCKETCTL_CODEX_HOMES", "")
			t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", filepath.Join(root, "rt"))
			cfg := agentcontrol.DefaultConfig()
			cfg.Codex.State, cfg.Codex.RealBinary = agentcontrol.StateEnabled, binary
			if err := agentcontrol.SaveConfig(cfg); err != nil {
				t.Fatal(err)
			}
			events := make(chan protocol.DaemonEvent, 2048)
			sm := NewSessionManager(events)
			defer sm.ShutdownCodex()
			sm.SetRemotePermissionPolicy(adapter.RemotePermissionPolicy{AllowDangerous: true})
			provider := sm.CodexRuntimeProvider()
			provider.probe = (agentcontrol.CodexProbe{Timeout: 20 * time.Second}).Probe
			var projectServer codexRuntimeSnapshot
			var backend *CodexAppServerBackend
			var originalTurn string
			if strings.HasPrefix(tc.name, "project") {
				c, err := provider.projectCoordinator(project)
				if err != nil {
					t.Fatal(err)
				}
				path, version, err := provider.resolve()
				if err != nil {
					t.Fatal(err)
				}
				caps, err := provider.probe(ctx, path, version)
				if err != nil {
					t.Fatal(err)
				}
				projectServer, err = c.ensureStarted(ctx, path, version, caps)
				if err != nil {
					t.Fatal(err)
				}
				client, gen, _ := c.backendClient()
				backend = newCodexAppServerBackend(sm, c, client, gen)
				if active {
					tc.want, err = backend.Start(ctx, protocol.SessionConfig{Agent: "codex", Cwd: project})
					if err != nil {
						t.Fatal(err)
					}
					tc.args = []string{"resume", tc.want}
					if err := backend.Send(ctx, tc.want, "active project request"); err != nil {
						t.Fatal(err)
					}
					select {
					case <-started:
					case <-ctx.Done():
						t.Fatal(ctx.Err())
					}
					rec, ok := sm.ActiveTurn(tc.want)
					if !ok {
						t.Fatal("missing active project turn")
					}
					originalTurn = rec.TurnID
				} else if err := backend.Resume(ctx, tc.want); err != nil {
					t.Fatal(err)
				}
			}
			resumed := make(chan string, 1)
			proxy := filepath.Join(root, "proxy")
			var bridge *codexapp.TUIBridge
			defer func() {
				if bridge != nil {
					bridge.Close()
				}
			}()
			l := agentcontrol.CodexLauncher{
				Environ: func() []string { return env }, Stdin: strings.NewReader(tc.input), Stderr: os.Stderr, ResolveBinary: func() (string, error) { return binary, nil },
				AcquireTimeout: 90 * time.Second,
				Acquire: func(ctx context.Context, p agentcontrol.AcquirePayload) (agentcontrol.AcquireResult, error) {
					if p.Intent != agentcontrol.IntentResume || p.SessionID != tc.want {
						return agentcontrol.AcquireResult{}, fmt.Errorf("unexpected acquire %+v", p)
					}
					p.TUIBridge = false
					res, e := provider.Acquire(ctx, agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(), Payload: p})
					if e != nil {
						return res, e
					}
					if backend != nil && (res.Generation != projectServer.Generation || res.RemoteURI != projectServer.RemoteURI) {
						return res, fmt.Errorf("wrong runtime %d", res.Generation)
					}
					bridge, err = codexapp.StartTUIBridge(proxy, res.RemoteURI, func(int) bool { return true }, func(int) func(string, json.RawMessage) func(json.RawMessage) {
						return func(method string, _ json.RawMessage) func(json.RawMessage) {
							if method != "thread/resume" {
								return nil
							}
							return func(raw json.RawMessage) {
								var r struct {
									Thread         struct{ ID string }
									ApprovalPolicy string
									Sandbox        struct{ Type string }
								}
								_ = json.Unmarshal(raw, &r)
								select {
								case resumed <- r.Thread.ID + "/" + r.ApprovalPolicy + "/" + r.Sandbox.Type:
								default:
								}
							}
						}
					})
					if err != nil {
						return res, err
					}
					res.RemoteURI = "unix://" + proxy
					return res, nil
				},
				Release: func(ctx context.Context, r agentcontrol.ReleasePayload) error {
					return provider.Release(ctx, agentcontrol.ReleaseRequest{Payload: r})
				},
				Execute: func(spec agentcontrol.ExecSpec) error {
					t.Logf("official TUI argv %q", spec.Args)
					cmd := exec.CommandContext(ctx, spec.Path, spec.Args...)
					cmd.Dir, cmd.Env = spec.Dir, spec.Env
					tty, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: 40, Cols: 120})
					if err != nil {
						return err
					}
					defer func() { _ = cmd.Process.Kill(); _ = tty.Close(); _ = cmd.Wait() }()
					terminal := make(chan string, 16)
					go func() {
						defer close(terminal)
						b := make([]byte, 8192)
						for {
							n, err := tty.Read(b)
							if n > 0 {
								select {
								case terminal <- string(b[:n]):
								case <-ctx.Done():
									return
								}
							}
							if err != nil {
								return
							}
						}
					}()
					var screen string
					var ready, selected, sent, answered bool
					var userTurn string
					var submitAgain <-chan time.Time
					for {
						if tc.name == "picker" && ready && selected && !sent {
							if _, err := tty.WriteString("\x1b[200~" + marker + "\x1b[201~"); err != nil {
								return err
							}
							submitAgain = time.After(500 * time.Millisecond)
							sent = true
						}
						select {
						case <-submitAgain:
							submitAgain = nil
							if userTurn == "" {
								if _, err := tty.WriteString("\r"); err != nil {
									return err
								}
								submitAgain = time.After(4 * time.Second)
							}
						case chunk, ok := <-terminal:
							if !ok {
								return fmt.Errorf("TUI exited during resume: %q", screen)
							}
							screen += chunk
							if strings.Contains(screen, "isolated history "+tc.want) {
								ready = true
							}
							if len(screen) > 2000 {
								screen = screen[len(screen)-2000:]
							}
							if strings.Contains(chunk, "\x1b[6n") {
								_, _ = tty.WriteString("\x1b[1;1R")
							}
						case id := <-resumed:
							if !strings.HasPrefix(id, tc.want+"/") || tc.name == "picker" && id != tc.want+"/never/dangerFullAccess" {
								return fmt.Errorf("TUI resumed %q, want %q", id, tc.want)
							}
							t.Logf("official TUI resumed %s", id)
							selected = true
							if active {
								if err := backend.interruptTurn(tc.want, originalTurn, "live-stop"); err != nil {
									return err
								}
							}
						case e := <-events:
							if active && selected && e.SessionID == tc.want && e.TurnID == originalTurn && e.Type == "turn_status" && e.TurnStatus == "interrupted" {
								t.Log("native interruption confirmed for original project turn")
								var fork struct {
									Thread struct{ ID, Path string }
								}
								if err := backend.client.Call(ctx, "thread/fork", map[string]any{"threadId": tc.want, "cwd": project}, &fork); err != nil {
									return err
								}
								if fork.Thread.ID == "" || fork.Thread.ID == tc.want {
									return fmt.Errorf("fork did not create a distinct thread")
								}
								for {
									meta, ok := adapter.ReadCodexRolloutMetadata(fork.Thread.Path)
									if ok && meta.ForkedFromID == tc.want {
										t.Log("native fork created an independent thread with the original rollout parent")
										return nil
									}
									select {
									case <-ctx.Done():
										return fmt.Errorf("missing native fork metadata: %w", ctx.Err())
									case <-time.After(50 * time.Millisecond):
									}
								}
							}
							if e.SessionID == tc.want && e.Type == "user_text" && e.Text == marker {
								userTurn = e.TurnID
							}
							if userTurn != "" && e.TurnID == userTurn && e.SessionID == tc.want && e.Type == "agent_text" && e.Text == "resume fixture completed" {
								answered = true
							}
							if answered && e.TurnID == userTurn && e.SessionID == tc.want && e.Type == "turn_status" && e.TurnStatus == "completed" {
								t.Logf("selected thread completed turn %s", e.TurnID)
								return nil
							}
						case <-ctx.Done():
							return fmt.Errorf("TUI resume timed out (history=%t selected=%t sent=%t answer=%t): %q", ready, selected, sent, answered, screen)
						}
					}
				},
			}
			if err := l.Run(ctx, tc.args, project); err != nil {
				t.Fatal(err)
			}
		})
	}
}
