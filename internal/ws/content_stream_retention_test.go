package ws

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestStreamCorrectionRetiresOnlyReplacedPrefix(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool")
	c := spoolClient(t, path)
	c.streamTransportSupported = true
	c.maxChunkBytes = 64 << 10
	c.maxEventBytes = 1 << 20
	e := protocol.DaemonEvent{Type: "agent_text", SessionID: "s", StreamID: "a", Streaming: true, Text: "prefix"}
	add := func(e protocol.DaemonEvent) {
		t.Helper()
		if frames, ok := c.appendPreparedOutboundUntil(&e, nil); !ok || len(frames) != 1 {
			t.Fatal("expected single frame")
		}
	}
	add(e)
	other := e
	other.StreamID = "b"
	add(other)
	e.Final = true
	e.Text = "changed"
	e.TotalBytes = len(e.Text)
	prepared, err := c.prepareOutboundLocked(&e, c.seqCtr+1)
	if err != nil || prepared.streamID == e.StreamID {
		t.Fatalf("no transport correction: %v", err)
	}
	if len(c.outboundStreams) != 2 {
		t.Fatal("preparation mutated live streams")
	}
	stop := make(chan struct{})
	close(stop)
	if _, ok := c.appendPreparedOutboundUntil(&e, stop); ok || len(c.outboundStreams) != 2 {
		t.Fatal("cancelled admission retired prefix")
	}
	add(e)
	if len(c.outboundStreams) != 1 || string(c.outboundStreams["b"].content) != "prefix" {
		t.Fatal("old stream retained or unrelated stream removed")
	}
	var final protocol.DaemonEvent
	if err := json.Unmarshal(c.outBuf[2].data, &final); err != nil || !final.Final || final.Text != "changed" || final.ByteOffset == nil || *final.ByteOffset != 0 {
		t.Fatal("invalid correction")
	}
	checkSpoolTail(t, path, c.outBuf)
	c.handleEventAck(protocol.EventAckMessage{UpToSeq: 1})
	checkSpoolTail(t, path, c.outBuf)
	if len(c.outBuf) != 2 {
		t.Fatal("partial ACK lost correction")
	}
}

func TestStreamProjectedCorrectionAdmission(t *testing.T) {
	for _, mode := range []string{"stream", "legacy", "quarantine"} {
		t.Run(mode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "spool")
			c := spoolClient(t, path)
			c.streamTransportSupported = true
			c.maxChunkBytes = 8
			c.maxEventBytes = 2048
			ev := protocol.DaemonEvent{Type: "tool_result", SessionID: "s", CallID: "i", StreamID: "private-old-stream", Streaming: true, Output: "previous", EventID: "first"}
			if _, ok := c.appendPreparedOutboundUntil(&ev, nil); !ok {
				t.Fatal("prefix failed")
			}
			c.handleEventAck(protocol.EventAckMessage{UpToSeq: 1})
			ev.SupersededStreamID = ev.StreamID
			ev.StreamID = "new"
			ev.Final = true
			ev.PreviousEventID = "first"
			ev.EventID = "second"
			ev.Output = "replaced output"
			ev.TotalBytes = len(ev.Output)
			if mode == "legacy" {
				c.streamTransportSupported = false
			}
			if mode == "quarantine" {
				c.maxOutCount = 1
			}
			frames, ok := c.appendPreparedOutboundUntil(&ev, nil)
			if !ok || len(frames) == 0 {
				t.Fatal("final not admitted")
			}
			for _, frame := range frames {
				if bytes.Contains(frame.data, []byte("private-old-stream")) {
					t.Fatal("local retirement hint leaked to wire")
				}
			}
			if mode == "quarantine" {
				if string(c.outboundStreams[ev.SupersededStreamID].content) != "previous" || !bytes.Contains(frames[0].data, []byte("event_delivery_error")) {
					t.Fatal("rejected replacement retired live prefix")
				}
				return
			}
			if len(c.outboundStreams) != 0 {
				t.Fatal("old projected stream retained")
			}
			if mode == "stream" && len(frames) != 2 {
				t.Fatal("missing replacement chunks")
			}
			checkSpoolTail(t, path, c.outBuf)
			if err := c.spool.Close(); err != nil {
				t.Fatal(err)
			}
			restored := spoolClient(t, path)
			if len(restored.outBuf) != len(frames) {
				t.Fatal("lost pending correction")
			}
			checkSpoolTail(t, path, frames)
		})
	}
}
