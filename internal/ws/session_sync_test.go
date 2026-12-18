package ws

import (
	"context"
	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSyncAdmissionBeforeContentAndPermanentOverflow(t *testing.T) {
	var upgrader websocket.Upgrader
	received := make(chan map[string]any, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		var reg protocol.RegisterMessage
		if conn.ReadJSON(&reg) != nil || !containsCapability(reg.Capabilities, sessionSyncCapability) {
			return
		}
		conn.WriteJSON(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", SupportsEventAck: true, Capabilities: []string{sessionSyncCapability}})
		for {
			var m map[string]any
			if conn.ReadJSON(&m) != nil {
				return
			}
			if m["type"] == "ping" {
				continue
			}
			received <- m
			if m["type"] == "session_sync_admit" {
				d := "allowed"
				if m["session_id"] == "overflow" {
					d = "denied"
				}
				conn.WriteJSON(map[string]any{"type": "session_sync_decision", "request_id": m["request_id"], "session_id": m["session_id"], "decision": d})
			}
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	client := newTestClient(wsURL(server.URL))
	client.pingInterval = time.Second
	client.pongWait = 10 * time.Second
	client.writeWait = 2 * time.Second
	local := func(string) bool { return true }
	if err := client.EnableSessionSync(dir, local, local); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	go client.Run(ctx)
	event := protocol.DaemonEvent{Type: "session_discovered", Source: "observer", SessionID: "overflow", Cwd: "/private", Title: "not for Relay", Status: "idle"}
	client.SendMsg(event)
	if !client.syncGate.excluded("overflow") {
		t.Fatal("overflow should be sticky")
	}
	client.SendDurableEvent(protocol.DaemonEvent{Type: "agent_text", SessionID: "overflow"})
	client.SendMsg(protocol.DaemonEvent{Type: "subagent_discovered", SessionID: "child", RootSessionID: "overflow"})
	client.SendMsg(protocol.DaemonEvent{Type: "agent_text", SessionID: "child"})
	if client.seqCtr != 0 {
		t.Fatal("denial reached the spool")
	}
	event.SessionID = "accepted"
	client.SendMsg(event)
	for _, expected := range []string{"session_sync_admit", "session_sync_admit", "session_discovered"} {
		select {
		case got := <-received:
			if got["type"] != expected {
				t.Fatalf("unexpected frame: %v", got)
			}
			if expected == "session_sync_admit" && len(got) != 4 {
				t.Fatalf("admission leaked metadata: %v", got)
			}
			if expected == "session_discovered" && got["session_id"] != "accepted" {
				t.Fatal("rejected output reached relay")
			}
		case <-ctx.Done():
			t.Fatal("missing " + expected)
		}
	}
	if !client.syncGate.stop("accepted") || !client.syncGate.stop("accepted") {
		t.Fatal("stop must be idempotent")
	}
	next := newTestClient("")
	if err := next.EnableSessionSync(dir, local, local); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"overflow", "child", "accepted"} {
		if !next.syncGate.excluded(id) {
			t.Fatalf("%s not excluded on restart", id)
		}
	}
}

func TestSyncStopRequestsAckBeforeNextHeartbeat(t *testing.T) {
	var upgrader websocket.Upgrader
	result := make(chan bool, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		var reg protocol.RegisterMessage
		if conn.ReadJSON(&reg) != nil {
			return
		}
		conn.WriteJSON(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", SupportsEventAck: true, Capabilities: []string{sessionSyncCapability}})
		var seq int64
		pings := 0
		for {
			var msg map[string]any
			if conn.ReadJSON(&msg) != nil {
				return
			}
			switch msg["type"] {
			case "session_sync_admit":
				conn.WriteJSON(map[string]any{"type": "session_sync_decision", "request_id": msg["request_id"], "session_id": "active", "decision": "allowed"})
			case "session_discovered":
				seq = int64(msg["seq"].(float64))
				conn.WriteJSON(map[string]any{"type": "session_sync_detach", "request_id": "stop", "session_id": "active"})
			case "ping":
				// The discovery is still being persisted at the first ping.
				pings++
				if pings == 2 && seq > 0 {
					conn.WriteJSON(map[string]any{"type": "event_ack", "up_to_seq": seq})
				}
			case "session_sync_detached":
				result <- pings >= 2 && msg["ok"] == true && msg["request_id"] == "stop"
				return
			}
		}
	}))
	defer server.Close()
	client := newTestClient(wsURL(server.URL))
	client.heartbeatJitter = func(max time.Duration) time.Duration { return max }
	client.pingInterval = time.Minute
	client.pongWait = 15 * time.Second
	client.writeWait = 2 * time.Second
	local := func(string) bool { return true }
	if err := client.EnableSessionSync(t.TempDir(), local, local); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go client.Run(ctx)
	client.SendDurableEvent(protocol.DaemonEvent{Type: "session_discovered", Source: "terminal", SessionID: "active", Status: "idle"})
	select {
	case ok := <-result:
		if !ok {
			t.Fatal("stop receipt preceded the persisted watermark")
		}
	case <-ctx.Done():
		t.Fatal("stop blocked on the ordinary heartbeat")
	}
}

func TestSyncStopDoesNotDetachRemoteOrReuseGrants(t *testing.T) {
	c := newTestClient("")
	if err := c.EnableSessionSync(t.TempDir(), func(string) bool { return true }, func(string) bool { return false }); err != nil {
		t.Fatal(err)
	}
	g := c.syncGate
	g.registered(protocol.RegisterAckMessage{Status: "ok", Capabilities: []string{sessionSyncCapability}})
	g.decisions[syncKey("local")] = "live"
	if g.stop("remote") || g.excluded("remote") {
		t.Fatal("remote was detached")
	}
	if !c.AdmitLocalSession(context.Background(), "local", "idle") {
		t.Fatal("missing live permission")
	}
	g.reconnecting()
	g.registered(protocol.RegisterAckMessage{Status: "ok"})
	if c.AdmitLocalSession(context.Background(), "local", "idle") {
		t.Fatal("unconfirmed registration reused stale permission")
	}
}
