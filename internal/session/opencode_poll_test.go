package session

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestOpenCodePollIdleSessionsShareStatusAndWakeOnBusy(t *testing.T) {
	var status, messages, todos atomic.Int32
	var busy atomic.Bool
	srv := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, password, ok := r.BasicAuth(); !ok || user != "opencode" || password == "" {
			t.Error("missing auth")
		}
		if !strings.HasPrefix(r.URL.Path, "/api/") && r.URL.Query().Get("directory") != "/repo" {
			t.Error("lost project scope")
		}
		switch {
		case r.URL.Path == "/session/status":
			status.Add(1)
			mode := "idle"
			if busy.Load() {
				mode = "busy"
			}
			fmt.Fprintf(w, `{"a":{"type":%q},"b":{"type":"idle"}}`, mode)
		case strings.HasSuffix(r.URL.Path, "/message"):
			messages.Add(1)
			if r.URL.Path == "/session/a/message" && busy.Load() {
				fmt.Fprint(w, `[{"info":{"role":"assistant","id":"m","time":{"created":1}},"parts":[{"id":"p","type":"text","text":"delta"}]}]`)
			} else {
				fmt.Fprint(w, "[]")
			}
		case strings.HasSuffix(r.URL.Path, "/todo"):
			todos.Add(1)
			fmt.Fprint(w, "[]")
		case strings.HasPrefix(r.URL.Path, "/api/session/"):
			fmt.Fprint(w, `{"data":{}}`)
		default:
			t.Errorf("unexpected request to %s", r.URL.Path)
		}
	}))
	out := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(out)
	c := newOpencodeCoordinator(sm)
	c.server = srv
	polls := map[string]*opencodePoll{"a": newOpencodePoll("a", false), "b": newOpencodePoll("b", false)}
	for id := range polls {
		sm.sessions[id] = &ProcessState{SessionID: id, Cwd: "/repo", Status: protocol.StatusIdle}
	}
	tick := func() {
		c.statusPolls.reset() // simulate expiry between ticks without sleeping
		var wg sync.WaitGroup
		for id, p := range polls {
			wg.Go(func() { c.pollSession(t.Context(), id, p) })
		}
		wg.Wait()
	}
	for range 4 {
		tick()
	}
	if status.Load() != 4 || messages.Load() != 6 || todos.Load() != 6 {
		t.Fatalf("status/message/Todo requests=%d/%d/%d, want 4/6/6", status.Load(), messages.Load(), todos.Load())
	}
	busy.Store(true)
	tick()
	if messages.Load() != 7 || todos.Load() != 7 {
		t.Fatalf("busy session did not wake independently, requests=%d/%d", messages.Load(), todos.Load())
	}
	for len(out) > 0 {
		ev := <-out
		if ev.Type == "agent_text" && ev.SessionID == "a" && ev.Streaming && ev.Text == "delta" {
			return
		}
	}
	t.Fatal("missing live increment")
}

func TestOpenCodePollScopeFailureAndCancellation(t *testing.T) {
	var reads atomic.Int32
	entered := make(chan struct{})
	srv := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := reads.Add(1)
		switch r.URL.Query().Get("directory") {
		case "/slow":
			if n == 1 {
				close(entered)
				<-r.Context().Done()
				return
			}
			fmt.Fprint(w, `{"a":{"type":"busy"},"b":{"type":"retry","attempt":2}}`)
		case "/empty":
			fmt.Fprint(w, `{}`)
		case "/denied":
			http.Error(w, "", http.StatusUnauthorized)
		default:
			t.Error("wrong directory")
		}
	}))
	other := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"a":{"type":"idle"}}`)
	}))
	var cache opencodeStatusPolls
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	scope := opencodePollScope{srv, "/slow"}
	done := make(chan error, 1)
	go func() { _, err := cache.read(ctx, scope, "a"); done <- err }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("status read not started")
	}
	waiter, stop := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer stop()
	if _, err := cache.read(waiter, scope, "b"); err != context.DeadlineExceeded || reads.Load() != 1 {
		t.Fatalf("cancelled waiter err=%v reads=%d", err, reads.Load())
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("owner cancellation ignored")
	}
	status, err := cache.read(t.Context(), scope, "b")
	if err != nil || status == nil || status.Type != "retry" || status.Attempt != 2 {
		t.Fatal("retry did not refresh")
	}
	status.Type = "modified"
	if s, err := cache.read(t.Context(), scope, "b"); err != nil || s.Type != "retry" || reads.Load() != 2 {
		t.Fatal("shared mutable status or redundant call")
	}
	if s, err := cache.read(t.Context(), opencodePollScope{srv, "/empty"}, "a"); err != nil || s != nil {
		t.Fatal("missing session became idle or leaked across directories")
	}
	if s, err := cache.read(t.Context(), opencodePollScope{other, "/slow"}, "a"); err != nil || s == nil || s.Type != "idle" {
		t.Fatal("leaked status across runtimes")
	}
	for range 2 {
		if s, err := cache.read(t.Context(), opencodePollScope{srv, "/denied"}, "a"); err == nil || s != nil {
			t.Fatal("authorization error became idle")
		}
	}
	if reads.Load() != 5 {
		t.Fatal("cached an authorization failure")
	}
}

func TestOpenCodePollFallbackRevisionsAndReconnect(t *testing.T) {
	var revision, reads atomic.Int32
	var missing atomic.Bool
	srv := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := revision.Load()
		switch r.URL.Path {
		case "/session/status":
			fmt.Fprint(w, `{}`)
		case "/session/s/message":
			reads.Add(1)
			if missing.Load() {
				fmt.Fprint(w, "[]")
				return
			}
			fmt.Fprintf(w, `[{"info":{"role":"assistant","id":"old","time":{"created":1,"completed":2}},"parts":[{"id":"p","type":"text","text":"r%d"}]},{"info":{"role":"assistant","id":"latest","time":{"created":3,"completed":4}}}]`, n)
		case "/session/s/todo":
			fmt.Fprintf(w, `[{"id":"todo","content":"r%d","status":"pending"}]`, n)
		case "/api/session/s":
			fmt.Fprint(w, `{"data":{}}`)
		case "/api/session":
			fmt.Fprintf(w, `{"data":[{"id":"s","time":{"updated":%d}}]}`, time.Now().UnixMilli())
		default:
			t.Error("unexpected request")
		}
	}))
	out := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(out)
	c := newOpencodeCoordinator(sm)
	c.server = srv
	c.tracked["s"] = func() {}
	sm.sessions["s"] = &ProcessState{SessionID: "s", Cwd: "/repo", Status: protocol.StatusIdle}
	p := newOpencodePoll("s", false)
	tick := func() { c.pollSession(t.Context(), "s", p) }
	var previousText, previousTodo string
	check := func(n int) {
		t.Helper()
		text, todo := 0, 0
		for len(out) > 0 {
			ev := <-out
			switch ev.Type {
			case "agent_text":
				text++
				if ev.MessageID != "old" || ev.Revision != n+1 || ev.Replace != (n > 0) || ev.PreviousEventID != previousText {
					t.Fatal("history revision lost its identity")
				}
				previousText = ev.EventID
			case "agent_todo":
				todo++
				if ev.PreviousEventID != previousTodo || len(ev.Todos) != 1 {
					t.Fatal("lost Todo history")
				}
				previousTodo = ev.EventID
			}
		}
		if text != 1 || todo != 1 {
			t.Fatalf("revision %d got text=%d todo=%d", n, text, todo)
		}
	}
	for range 8 {
		tick()
	}
	check(0)
	if reads.Load() != 4 {
		t.Fatalf("idle history reads=%d want 4", reads.Load())
	}
	revision.Store(1)
	for range 5 {
		tick()
	}
	check(1) // no native hint, unchanged latest message
	for i, wake := range []func(){func() { sm.UpdateLastActivity("s") }, func() { c.discoverOnce(t.Context()) }, c.resetPollsOnReconnect} {
		for attempts := 0; attempts < 4 && p.skip == 0; attempts++ {
			tick()
		}
		if p.skip == 0 {
			t.Fatal("session never entered backoff")
		}
		revision.Store(int32(i + 2))
		wake()
		tick()
		check(i + 2)
	}
	// Empty snapshots and absent native status must not be treated as idle.
	missing.Store(true)
	sm.UpdateLastActivity("s")
	before := reads.Load()
	for range 5 {
		tick()
	}
	if reads.Load()-before != 5 {
		t.Fatal("backoff with no idle evidence")
	}
	for len(out) > 0 {
		if (<-out).Type == "session_status" {
			t.Fatal("inferred status with missing history")
		}
	}
}

func TestOpenCodePollRuntimeSwapDropsLateResponses(t *testing.T) {
	replacement := startFakeOpenCodeServer(t, http.NotFoundHandler())
	for _, path := range []string{"/session/s/todo", "/api/session/s"} {
		t.Run(path, func(t *testing.T) {
			out := make(chan protocol.DaemonEvent, 8)
			sm := NewSessionManager(out)
			sm.sessions["s"] = &ProcessState{SessionID: "s", Cwd: "/repo", Status: protocol.StatusIdle}
			c := newOpencodeCoordinator(sm)
			c.server = startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == path {
					c.mu.Lock()
					c.server = replacement
					c.mu.Unlock()
				}
				switch r.URL.Path {
				case "/session/status":
					fmt.Fprint(w, `{}`)
				case "/session/s/message":
					fmt.Fprint(w, `[]`)
				case "/session/s/todo":
					fmt.Fprint(w, `[{"id":"stale","content":"old"}]`)
				case "/api/session/s":
					fmt.Fprint(w, `{"data":{"title":"stale"}}`)
				default:
					t.Error("unexpected request")
				}
			}))
			p := newOpencodePoll("s", false)
			p.tick = 2
			c.pollSession(t.Context(), "s", p)
			if c.srv() != replacement {
				t.Fatal("runtime did not change")
			}
			for len(out) > 0 {
				ev := <-out
				if ev.Type == "session_title_update" || (path == "/session/s/todo" && ev.Type == "agent_todo") {
					t.Errorf("stale event %q", ev.Type)
				}
			}
		})
	}
}
