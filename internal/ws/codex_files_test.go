//go:build darwin || linux

package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/sessionfile"
)

func TestCodexFilesSocketLease(t *testing.T) {
	token := strings.Repeat("a", 64)
	gate := make(chan struct{})
	ack := make(chan protocol.RegisterMessage, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		up := websocket.Upgrader{}
		peer, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer peer.Close()
		var reg protocol.RegisterMessage
		if err := peer.ReadJSON(&reg); err != nil {
			return
		}
		ack <- reg
		_ = peer.WriteJSON(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", CodexSessionFiles: true, SessionFileToken: token})
		_ = peer.WriteJSON(map[string]any{"type": "session_file_retry", "session_id": "s", "path": "bad", "file_id": token, "generation": 1})
		<-gate
	}))
	defer server.Close()
	client := newTestClient(wsURL(server.URL))
	initial, _ := json.Marshal(client.agentRegisterMessage())
	if strings.Contains(string(initial), "codex_session_files") {
		t.Fatal("advertised by default")
	}
	manager, err := sessionfile.New(sessionfile.Options{Owner: "me", Host: "host", Relay: wsURL(server.URL), Directory: t.TempDir(), HTTP: server.Client(), Resolve: func(string, bool) (string, string, bool) { t.Error("unexpected source lookup"); return "", "", false }})
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()
	client.CodexFiles = manager
	client.onRegisterAck(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", SessionFileToken: token})
	if manager.Enabled() {
		t.Fatal("old relay authorized file reads")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- client.connectAndServe(ctx) }()
	select {
	case got := <-ack:
		if !got.CodexSessionFiles {
			t.Error("missing opt-in registration")
		}
	case <-ctx.Done():
		t.Error("no registration")
	}
	for !manager.Enabled() && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	if !manager.Enabled() {
		t.Error("missing scoped lease")
	}
	close(gate)
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("connection did not close")
	}
	if manager.Enabled() {
		t.Fatal("lease survived socket")
	}
}
