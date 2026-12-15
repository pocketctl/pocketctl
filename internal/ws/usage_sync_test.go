package ws

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/usageanalytics"
)

func TestUsageSpoolHasIndependentAcknowledgement(t *testing.T) {
	t.Setenv("POCKETCTL_USAGE_SYNC_SHADOW", "1")
	path := filepath.Join(t.TempDir(), "events.log")
	c := spoolClient(t, path)
	c.SetStartedAt(55)
	r := c.agentRegisterMessage()
	if r.UsageStore == "" || !containsCapability(r.Capabilities, protocol.UsageSyncCapability) {
		t.Fatal("no usage negotiation")
	}
	ack := protocol.RegisterAckMessage{Status: "ok", SupportsEventAck: true, DaemonGeneration: 55, UsageEpoch: "epoch"}
	c.onRegisterAck(ack)
	if c.usageEpoch != "" {
		t.Fatal("legacy relay enabled shadow")
	}
	ack.Capabilities = []string{protocol.UsageSyncCapability}
	c.onRegisterAck(ack)
	seq, _, ok := c.appendOutbound(&protocol.DaemonEvent{Type: "agent_text", SessionID: "s", Usage: &protocol.ContextUsage{InputTokens: 5},
		UsageMeta: usageanalytics.Metadata("claude-code", "id", "", "2026-01-01T00:00:01Z", "", "excludes_cache", 1)})
	if !ok {
		t.Fatal("append")
	}
	c.handleEventAck(protocol.EventAckMessage{UpToSeq: seq, DaemonGeneration: 55})
	checkSpoolTail(t, path, nil)
	c.spool.Close()
	restarted := spoolClient(t, path)
	restarted.SetStartedAt(56)
	ack.DaemonGeneration = 56
	ack.UsageEpoch = "new"
	restarted.onRegisterAck(ack)
	now := time.Now().Add(time.Second)
	raw, digest, err := restarted.spool.daily.Next(now)
	var snapshot usageanalytics.Snapshot
	if err != nil || json.Unmarshal(raw, &snapshot) != nil || snapshot.Generation != 55 {
		t.Fatalf("%s %v", raw, err)
	}
	receipt := protocol.UsageSyncAck{Epoch: "epoch", Digest: digest, Session: snapshot.Session, Shard: snapshot.Shard, Revision: snapshot.Revision}
	restarted.ackUsage(receipt)
	if _, got, err := restarted.spool.daily.Next(now.Add(time.Minute)); err != nil || got != digest {
		t.Fatal("old writer acknowledged new connection")
	}
	receipt.Epoch = "new"
	restarted.ackUsage(receipt)
	if raw, _, err = restarted.spool.daily.Next(now.Add(time.Hour)); err != nil || raw != nil {
		t.Fatal("confirmed snapshot retried")
	}
}

func TestUsageSyncWebSocket(t *testing.T) {
	t.Setenv("POCKETCTL_USAGE_SYNC_SHADOW", "1")
	received := make(chan protocol.UsageSyncChunk, 1)
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var ev protocol.DaemonEvent
			if json.Unmarshal(data, &ev) != nil {
				return
			}
			switch ev.Type {
			case "register":
				var reg protocol.RegisterMessage
				if json.Unmarshal(data, &reg) != nil || reg.UsageStore == "" || !containsCapability(reg.Capabilities, protocol.UsageSyncCapability) {
					return
				}
				_ = conn.WriteJSON(protocol.RegisterAckMessage{Type: "register_ack", Status: "ok", SupportsEventAck: true, DaemonGeneration: 10, UsageEpoch: "server", Capabilities: []string{protocol.UsageSyncCapability}})
			case "agent_text":
				_ = conn.WriteJSON(protocol.EventAckMessage{Type: "event_ack", UpToSeq: ev.Seq, DaemonGeneration: 10})
			case "usage_sync_chunk":
				var frame protocol.UsageSyncChunk
				if json.Unmarshal(data, &frame) != nil || ev.Seq != 0 {
					return
				}
				received <- frame
				_ = conn.WriteJSON(map[string]any{"type": "usage_sync_ack", "epoch": "server", "digest": frame.Digest})
				_ = conn.WriteJSON(map[string]any{"type": "fixture_command"})
			}
		}
	}))
	defer server.Close()
	out := make(chan protocol.DaemonEvent, 1)
	c := NewClient(wsURL(server.URL), "fixture", "host", nil, nil, nil, out, quietLogger())
	c.SetStartedAt(10)
	if err := c.InitSpool(filepath.Join(t.TempDir(), "host.log")); err != nil {
		t.Fatal(err)
	}
	defer c.spool.Close()
	out <- protocol.DaemonEvent{Type: "agent_text", SessionID: "s", Usage: &protocol.ContextUsage{InputTokens: 5}, UsageMeta: usageanalytics.Metadata("claude-code", "id", "", "2026-01-01T00:00:01Z", "", "excludes_cache", 1)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = c.Run(ctx) }()
	defer func() { cancel(); <-done }()
	select {
	case frame := <-received:
		var s usageanalytics.Snapshot
		if frame.Epoch != "server" || frame.Count != 1 || frame.Digest != fmt.Sprintf("%x", sha256.Sum256(frame.Data)) || json.Unmarshal(frame.Data, &s) != nil || s.Cells[0].Total != 5 {
			t.Fatal("invalid shadow frame")
		}
		select {
		case cmd := <-c.CommandCh:
			if cmd.Type != "fixture_command" {
				t.Fatalf("transport ACK forwarded as command %q", cmd.Type)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("command not delivered")
		}
	case <-time.After(6 * time.Second):
		t.Fatal("usage frame missing")
	}
}

func TestUsageCaptureFailuresPreservePrimaryTransport(t *testing.T) {
	for _, fault := range []string{"closed_sqlite", "bad_metadata"} {
		t.Run(fault, func(t *testing.T) {
			t.Setenv("POCKETCTL_USAGE_SYNC_SHADOW", "1")
			path := filepath.Join(t.TempDir(), "events.log")
			c := spoolClient(t, path)
			c.SetStartedAt(55)
			ack := protocol.RegisterAckMessage{Status: "ok", SupportsEventAck: true, DaemonGeneration: 55, UsageEpoch: "epoch", Capabilities: []string{protocol.UsageSyncCapability}}
			c.onRegisterAck(ack)
			seq, _, ok := c.appendOutbound(&protocol.DaemonEvent{Type: "agent_text", SessionID: "s", Text: "private dialogue", Usage: &protocol.ContextUsage{InputTokens: 5}, UsageMeta: usageanalytics.Metadata("claude-code", "id", "", "2026-01-01T00:00:01Z", "", "excludes_cache", 1)})
			if !ok {
				t.Fatal("append")
			}
			switch fault {
			case "closed_sqlite":
				c.spool.daily.Close()
			case "bad_metadata":
				c.outBuf[0].data = bytes.Replace(c.outBuf[0].data, []byte(`"revision":1`), []byte(`"revision":"invalid"`), 1)
			}
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 55, UpToSeq: seq})
			if c.ackedSeq != seq || len(c.outBuf) != 0 || c.usageEpoch != "" || c.agentRegisterMessage().UsageStore != "" {
				t.Fatal("failed shadow blocked primary ACK or re-advertised itself")
			}
			raw, err := os.ReadFile(path + ".usage.quarantine")
			if err != nil || !bytes.Contains(raw, []byte("input_tokens")) || bytes.Contains(raw, []byte("private dialogue")) {
				t.Fatalf("quarantine %v %s", err, raw)
			}
			c.onRegisterAck(ack)
			if c.usageEpoch != "" {
				t.Fatal("re-enabled on registration")
			}
			enqueueSpoolText(t, c, "next")
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 55, UpToSeq: seq + 1})
			checkSpoolTail(t, path, nil)
			c.spool.Close()
			next := spoolClient(t, path)
			next.SetStartedAt(56)
			if next.usageAvailable() || next.agentRegisterMessage().UsageStore != "" {
				t.Fatal("re-enabled on restart")
			}
		})
	}
}
