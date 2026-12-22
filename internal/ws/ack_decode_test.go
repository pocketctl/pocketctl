package ws

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestACKCallbackAndReplayUseDifferentIDs(t *testing.T) {
	for _, withCache := range []bool{true, false} {
		t.Run(fmt.Sprintf("cache=%t", withCache), func(t *testing.T) {
			c := replayTestClient(t, t.TempDir(), 1)
			if !withCache {
				c.replayACKs = nil
			}
			c.SetStartedAt(7)
			var batches [][]string
			c.OnEventsAcknowledged = func(ids []string) {
				if !c.outMu.TryLock() {
					t.Fatal("callback invoked under outbound lock")
				}
				c.outMu.Unlock()
				batches = append(batches, ids)
			}
			// The cursor observes every nonempty ID in order, even when the
			// transport acknowledged a diagnostic or an incomplete logical stream.
			frames := []string{
				`{"type":"agent_text","event_id":"jsonl:s:1:0"}`,
				`{"type":"event_delivery_error","event_id":"jsonl:s:2:0"}`,
				`{"type":"agent_text","streaming":true,"stream_id":"a","chunk_seq":0,"byte_offset":0,"text":"猫"}`,
				`{"type":"agent_text","event_id":"jsonl:s:4:0","revision":"invalid"}`,
				`{"type":"agent_text","event_id":"jsonl:s:1:0"}`,
				`{"type":"agent_text","event_id":42}`,
				`{"type":"agent_text","event_id":"jsonl:s:7:0","streaming":true,"stream_id":"a","chunk_seq":1,"byte_offset":3,"text":"!","final":true,"total_bytes":4}`,
				`{"type":"agent_text","event_id":"jsonl:s:8:0","streaming":true,"stream_id":"b","chunk_seq":2,"byte_offset":4,"text":"!","final":true,"total_bytes":5}`,
			}
			for _, raw := range frames {
				c.seqCtr++
				c.outBuf = append(c.outBuf, bufferedEvent{seq: c.seqCtr, data: []byte(raw)})
				c.outBytes += len(raw)
			}
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 6, UpToSeq: 8})
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 7, UpToSeq: 5})
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 7, UpToSeq: 5})
			if len(batches) != 1 || !slices.Equal(batches[0], []string{"jsonl:s:1:0", "jsonl:s:2:0", "jsonl:s:4:0", "jsonl:s:1:0"}) || len(c.outBuf) != 3 {
				t.Fatalf("partial ACK callbacks=%v pending=%d", batches, len(c.outBuf))
			}
			if withCache && (len(c.replayACKs.keys) != 1 || !c.replayACKs.contains("jsonl:s:1:0")) {
				t.Fatal("invalid partial replay checkpoint")
			}
			c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 7, UpToSeq: 8})
			if len(batches) != 2 || !slices.Equal(batches[1], []string{"jsonl:s:7:0", "jsonl:s:8:0"}) || c.outBytes != 0 {
				t.Fatalf("final callbacks=%v", batches)
			}
			if withCache && (len(c.replayACKs.keys) != 2 || !c.replayACKs.contains("jsonl:s:7:0")) {
				t.Fatal("only complete facts may advance the replay checkpoint")
			}
		})
	}
}

func TestACKCallbackReadsRepairedWireID(t *testing.T) {
	c := replayTestClient(t, t.TempDir(), 1)
	var got []string
	c.OnEventsAcknowledged = func(ids []string) { got = append(got, ids...) }
	event := protocol.DaemonEvent{Type: "agent_text", EventID: "jsonl:s:3:0", Text: "original"}
	if _, ok := c.appendPreparedOutboundUntil(&event, nil); !ok {
		t.Fatal("enqueue failed")
	}
	c.outMu.Lock()
	repaired, err := c.repairBufferedEventsLocked(func(bufferedEvent) bool { return true })
	c.outMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := repaired[1]; !ok {
		t.Fatal("expected a replacement diagnostic for sequence 1")
	}
	c.handleEventAck(protocol.EventAckMessage{UpToSeq: 1})
	if !slices.Equal(got, []string{event.EventID}) || c.replayACKs.contains(event.EventID) {
		t.Fatalf("repair callback=%v, cached=%t", got, c.replayACKs.contains(event.EventID))
	}
	c.appendOutbound(&event)
	c.onRegisterAck(protocol.RegisterAckMessage{Status: "ok"})
	if len(got) != 1 || c.replayACKs.contains(event.EventID) {
		t.Fatal("legacy trim delivered an ACK callback")
	}
}

func BenchmarkACKDecode64(b *testing.B) {
	c := newTestClient("ws://example")
	c.replayACKs = &replayACKCache{keys: make(map[string]bool)}
	c.OnEventsAcknowledged = func(ids []string) {
		if len(ids) != 64 {
			b.Fatal("missing callbacks")
		}
	}
	frames := make([]bufferedEvent, 64)
	bytesN := 0
	for i := range frames {
		e := protocol.DaemonEvent{Seq: int64(i + 1), Type: "agent_text", Text: strings.Repeat("文", 128), EventID: fmt.Sprintf("codex:1:part:hash:%d:delta", i)}
		data, err := json.Marshal(e)
		if err != nil {
			b.Fatal(err)
		}
		frames[i] = bufferedEvent{seq: e.Seq, data: data}
		bytesN += len(data)
	}
	c.seqCtr = 64
	b.SetBytes(int64(bytesN))
	b.ReportAllocs()
	for b.Loop() {
		c.ackedSeq = 0
		c.outBuf = append(c.outBuf[:0], frames...)
		c.outBytes = bytesN
		c.handleEventAck(protocol.EventAckMessage{UpToSeq: 64})
	}
}
