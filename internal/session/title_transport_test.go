package session

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/ws"
)

func TestNativeTitleSocketSequenceAfterDiscovery(t *testing.T) {
	for _, mode := range []string{"legacy", "event-ack"} {
		t.Run(mode, func(t *testing.T) {
			received := make(chan protocol.DaemonEvent, 8)
			upgrader := websocket.Upgrader{}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				for {
					var event protocol.DaemonEvent
					if err := conn.ReadJSON(&event); err != nil {
						return
					}
					if event.Type == "register" {
						_ = conn.WriteJSON(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", SupportsEventAck: mode == "event-ack"})
					} else if event.Seq > 0 {
						if mode == "event-ack" {
							_ = conn.WriteJSON(protocol.EventAckMessage{Type: "event_ack", UpToSeq: event.Seq})
						}
						received <- event
					}
				}
			}))
			defer srv.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			output := make(chan protocol.DaemonEvent, 8)
			sm := NewSessionManager(output)
			sm.sessions["s"] = &ProcessState{SessionID: "s"}
			client := ws.NewClient("ws"+strings.TrimPrefix(srv.URL, "http"), "test", "daemon", nil, nil, nil, output, slog.New(slog.NewTextHandler(io.Discard, nil)))
			now := time.Unix(1_800_000_000, 0)
			client.OnEvent = func(event protocol.DaemonEvent) []protocol.DaemonEvent {
				if !sm.PrepareNativeTitle(&event, now) {
					return nil
				}
				sm.RecheckNativeTitleAfterAnnouncement(&event, now)
				return []protocol.DaemonEvent{event}
			}
			go client.Run(ctx)
			wantFrame := func(seq int64, kind, title string) {
				t.Helper()
				select {
				case ev := <-received:
					if ev.Seq != seq || ev.Type != kind || ev.Title != title {
						t.Fatalf("got (%d, %s, %q), want (%d, %s, %q)", ev.Seq, ev.Type, ev.Title, seq, kind, title)
					}
				case <-time.After(3 * time.Second):
					t.Fatalf("missing %s on socket", kind)
				}
			}
			event := protocol.DaemonEvent{Type: "session_title_update", SessionID: "s", Title: "first", TitleSource: "claude-code-manual"}
			output <- event // relay row is not ready at this point
			output <- event
			output <- protocol.DaemonEvent{Type: "session_discovered", SessionID: "s"}
			wantFrame(1, "session_title_update", "first")
			wantFrame(2, "session_discovered", "")
			due := sm.pendingTitleEvents(now)
			if len(due) != 1 {
				t.Fatal("no same-connection reconciliation after discovery")
			}
			output <- due[0]
			event.Title = "renamed"
			output <- event
			output <- event
			output <- protocol.DaemonEvent{Type: "session_status", SessionID: "s", Status: "idle"}
			wantFrame(3, "session_title_update", "first")
			wantFrame(4, "session_title_update", "renamed")
			wantFrame(5, "session_status", "")
		})
	}
}
