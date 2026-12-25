//go:build !windows

package session

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// The proxy owns the child process. Closing the daemon-side stream must
// not close the child's stdin or the app-server exits before the observer.
type nativeProxyWriter struct{ *os.File }

func (nativeProxyWriter) Close() error { return nil }

// Pass an absolute path to an official binary (not the PocketCtl shim).
// The proxy reads a real successful turn/start frame, disconnects before
// forwarding it and keeps observing the isolated native process.
func TestNativeInputLostReply(t *testing.T) {
	binary := os.Getenv("POCKETCTL_TEST_CODEX_NATIVE")
	if binary == "" {
		t.Skip("set POCKETCTL_TEST_CODEX_NATIVE for the loopback native canary")
	}
	if !filepath.IsAbs(binary) {
		t.Fatal("absolute Codex binary required")
	}
	for _, queued := range []bool{false, true} {
		t.Run(fmt.Sprintf("queue=%t", queued), func(t *testing.T) {
			const marker = "pctl-local-b02-7d78"
			home := t.TempDir()
			var calls atomic.Int32
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(io.LimitReader(r.Body, 2<<20))
				if !strings.Contains(string(body), marker) {
					http.Error(w, "unknown fixture", 400)
					return
				}
				calls.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_b02\",\"status\":\"in_progress\",\"output\":[]}}\n\n")
				fmt.Fprint(w, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_b02\",\"status\":\"completed\",\"output\":[]}}\n\n")
			}))
			defer model.Close()
			config := fmt.Sprintf("model_provider='fixture'\nmodel='fixture'\n[model_providers.fixture]\nname='loopback'\nbase_url=%q\nwire_api='responses'\nrequest_max_retries=0\nstream_max_retries=0\nrequires_openai_auth=false\n", model.URL)
			if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, binary, "app-server", "--listen", "stdio://")
			cmd.Dir = home
			cmd.Env = []string{"HOME=" + home, "CODEX_HOME=" + home, "PATH=" + os.Getenv("PATH"), "TMPDIR=" + home}
			stdin, write, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer write.Close()
			defer stdin.Close()
			cmd.Stdin = stdin
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err = cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { cancel(); _ = cmd.Wait() }()
			_ = stdin.Close()
			read, proxy := io.Pipe()
			var dropped, observed atomic.Int32
			completed := make(chan struct{}, 1)
			go func() {
				defer proxy.Close()
				stream := bufio.NewReader(stdout)
				for {
					line, err := stream.ReadBytes('\n')
					if err != nil {
						return
					}
					var frame struct {
						Method string
						Result struct{ Turn struct{ ID string } }
						Params struct {
							Item struct{ Type string }
							Turn struct{ Status string }
						}
					}
					if json.Unmarshal(line, &frame) != nil {
						continue
					}
					if frame.Result.Turn.ID != "" {
						dropped.Add(1)
						_ = proxy.CloseWithError(io.ErrUnexpectedEOF)
					}
					if frame.Method == "item/completed" && frame.Params.Item.Type == "userMessage" && strings.Contains(string(line), marker) {
						observed.Add(1)
					}
					if frame.Method == "turn/completed" {
						select {
						case completed <- struct{}{}:
						default:
						}
					}
					if dropped.Load() == 0 {
						if _, err = proxy.Write(line); err != nil {
							return
						}
					}
				}
			}()
			client := codexapp.NewStdioClient(read, nativeProxyWriter{write})
			defer client.Close()
			if err = client.Initialize(ctx, map[string]any{"clientInfo": map[string]string{"name": "pctl-b02", "version": "1"}, "capabilities": map[string]bool{"experimentalApi": true}}, nil); err != nil {
				t.Fatal(err)
			}
			var opened struct{ Thread struct{ ID string } }
			if err = client.Call(ctx, "thread/start", map[string]any{"cwd": home, "model": "fixture", "sandbox": "read-only", "approvalPolicy": "never"}, &opened); err != nil {
				t.Fatal(err)
			}
			id := opened.Thread.ID
			b, _ := nativeMemoryCodexBackend(t)
			b.coord.mu.Lock()
			b.coord.runtime.Client = client
			b.client = client
			b.coord.mu.Unlock()
			b.sm.sessions[id] = &ProcessState{SessionID: id, Agent: adapter.AgentCodex, Backend: b, Source: "daemon", ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle, Cwd: home}
			out, err := b.sm.SendMessageWithOutcome(ctx, UserMessageInput{SessionID: id, QueueDispatch: queued, RequestID: "r-b02", MsgID: "m-b02", Content: marker})
			if !IsNativeSessionCreateUncertain(err) || out.Evidence != "write_unconfirmed" {
				t.Fatalf("native outcome=%+v err=%v", out, err)
			}
			select {
			case <-completed:
			case <-ctx.Done():
				t.Errorf("native observation timed out")
			}
			t.Logf("r-b02/m-b02 native inputs=%d model calls=%d dropped replies=%d outcome=%s", observed.Load(), calls.Load(), dropped.Load(), out.Evidence)
			if observed.Load() != 1 || calls.Load() != 1 || dropped.Load() != 1 {
				t.Fatal("unexpected native counts")
			}
		})
	}
}
