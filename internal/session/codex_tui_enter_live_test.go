//go:build darwin || linux

package session

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Launch the production launcher in a separate process. OS peer credentials
// distinguish it from the TUI and from the daemon serving the control socket.
func TestCodexTUILauncherChild(t *testing.T) {
	home := os.Getenv("POCKETCTL_TEST_TUI_LAUNCHER_HOME")
	if home == "" {
		t.Skip("launcher subprocess")
	}
	t.Setenv("HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", os.Getenv("POCKETCTL_TEST_TUI_RUNTIME"))
	if err := agentcontrol.NewCodexLauncher().Run(context.Background(), []string{"--no-alt-screen"}, ""); err != nil {
		t.Fatal(err)
	}
}

func TestInstalledCodexTUIEnterMemoryProof(t *testing.T) {
	binary := os.Getenv("POCKETCTL_CODEX_TUI_SMOKE_BINARY")
	if binary == "" {
		t.Skip("set POCKETCTL_CODEX_TUI_SMOKE_BINARY to the installed Codex executable")
	}
	for _, pair := range os.Environ() {
		key, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(key, "CODEX_") || strings.HasPrefix(key, "OPENAI_") || strings.HasPrefix(key, "POCKETCTL_") {
			t.Setenv(key, "")
		}
	}
	base := shortCodexRuntimeDir(t)
	home := filepath.Join(base, "home")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", base)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", filepath.Join(base, "rt"))
	t.Setenv("TERM", "xterm-256color")
	work := t.TempDir()
	physical, err := filepath.EvalSymlinks(work)
	if err != nil {
		t.Fatal(err)
	}
	prompts := []string{"First Enter receipt fixture", "Second Enter receipt fixture"}
	var modelCalls [2]atomic.Int32
	var responses atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/responses") {
			http.NotFound(w, r)
			return
		}
		var request struct {
			Input []struct {
				Role    string
				Content []struct{ Text string }
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "invalid input", 400)
			return
		}
		// The stock TUI can generate a title in a separate ephemeral thread.
		// Count model calls for the actual user input only.
		for i := len(request.Input) - 1; i >= 0; i-- {
			msg := request.Input[i]
			if msg.Role != "user" {
				continue
			}
			for _, part := range msg.Content {
				for j, prompt := range prompts {
					if part.Text == prompt {
						modelCalls[j].Add(1)
					}
				}
			}
			break
		}
		responseID := fmt.Sprintf("resp_fixture_%d", responses.Add(1))
		w.Header().Set("Content-Type", "text/event-stream")
		item := map[string]any{"id": "msg_" + responseID, "type": "message", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]string{"type": "output_text", "text": "fixture answer"}}}
		for _, ev := range []map[string]any{{"type": "response.created", "response": map[string]string{"id": responseID, "status": "in_progress"}}, {"type": "response.output_item.done", "output_index": 0, "item": item}, {"type": "response.completed", "response": map[string]any{"id": responseID, "status": "completed", "output": []any{item}}}} {
			data, _ := json.Marshal(ev)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev["type"], data)
		}
	}))
	defer model.Close()
	catalog, err := filepath.Abs("../../scripts/verification/codex-docker/models.json")
	if err != nil {
		t.Fatal(err)
	}
	settings := fmt.Sprintf("model_provider = \"fixture\"\nmodel = \"fixture\"\nmodel_catalog_json = %q\ncheck_for_update_on_startup = false\n[model_providers.fixture]\nname = \"Loopback\"\nbase_url = %q\nwire_api = \"responses\"\nrequires_openai_auth = false\n[projects.%q]\ntrust_level = \"trusted\"\n", catalog, model.URL+"/v1", physical)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = binary
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	events := make(chan protocol.DaemonEvent, 4096)
	sm := NewSessionManager(events)
	allowCwdForTest(t, sm)
	sm.SetMemoryDispatchOwner("fixture", "fixture", "fixture")
	defer sm.ShutdownCodex()
	provider := sm.CodexRuntimeProvider()
	provider.probe = (agentcontrol.CodexProbe{Timeout: 20 * time.Second}).Probe
	server := agentcontrol.NewServer(config.AgentControlSocketPath(), map[string]agentcontrol.RuntimeProvider{"codex": provider})
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCodexTUILauncherChild$")
	cmd.Dir = physical
	cmd.Env = append(os.Environ(), "POCKETCTL_TEST_TUI_LAUNCHER_HOME="+base, "POCKETCTL_TEST_TUI_RUNTIME="+os.Getenv("POCKETCTL_CODEX_RUNTIME_DIR"))
	tty, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); _ = tty.Close(); _ = cmd.Wait() }()
	screen := make(chan string, 256)
	go func() {
		defer close(screen)
		var buf [8192]byte
		for {
			n, err := tty.Read(buf[:])
			if n > 0 {
				select {
				case screen <- string(buf[:n]):
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	var view string
	var sent, answer bool
	var trusted, rawUser, index int
	var previousTurn, currentTurn string
	sendPrompt := func() {
		t.Helper()
		if _, err := tty.WriteString(prompts[index]); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
		if _, err := tty.WriteString("\r"); err != nil {
			t.Fatal(err)
		}
		sent = true
	}
	for {
		select {
		case s, ok := <-screen:
			if !ok {
				t.Fatalf("TUI exited: %q", view)
			}
			view += s
			if len(view) > 8000 {
				view = view[len(view)-8000:]
			}
			if strings.Contains(s, "\x1b[6n") {
				_, _ = tty.WriteString("\x1b[1;1R")
			}
			if !sent && (strings.Contains(view, "shortcuts") || strings.Contains(view, "context left") || strings.Contains(view, "? for")) {
				sendPrompt()
			}
		case e := <-events:
			sm.EnrichOutgoingEvent(&e)
			if e.Type == "user_text" && e.Text == prompts[index] {
				currentTurn = e.TurnID
				rawUser++
				if e.MemorySource != nil && e.MemorySource.SourcePath == "managed_dispatch" && e.MemorySource.AcceptedInputEventID != "" && e.MemorySource.LineageComplete {
					trusted++
				}
			}
			if e.Type == "agent_text" && e.MessagePhase == "final_answer" && currentTurn != "" && currentTurn == e.TurnID {
				answer = true
			}
			if e.Type == "turn_status" && e.TurnStatus == "completed" && sent && e.TurnID == currentTurn && currentTurn != "" {
				if currentTurn == previousTurn || trusted != 1 || rawUser != 1 || modelCalls[index].Load() != 1 || !answer || e.MemorySource == nil || !strings.HasPrefix(e.MemorySource.EventID, "codex-dialogue-v1:") || !e.MemorySource.LineageComplete {
					t.Fatalf("input=%d model=%d user=%d trusted=%d answer=%t terminal=%+v", index+1, modelCalls[index].Load(), rawUser, trusted, answer, e.MemorySource)
				}
				if index+1 == len(prompts) {
					return
				}
				index++
				previousTurn, currentTurn = currentTurn, ""
				trusted, rawUser, answer = 0, 0, false
				sendPrompt()
			}
		case <-ctx.Done():
			t.Fatalf("timeout: sent=%t input=%d model=%d user=%d trusted=%d answer=%t", sent, index+1, modelCalls[index].Load(), rawUser, trusted, answer)
		}
	}
}
