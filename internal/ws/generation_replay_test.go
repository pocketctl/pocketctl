package ws

import (
	"bytes"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Registration is a connection boundary, not a new sequence namespace.
// Across processes the unacknowledged tail, if any, sets the next sequence.
func TestCodexSpoolGenerationReplay(t *testing.T) {
	dir := t.TempDir()
	open := func(gen int64) *Client {
		c := replayTestClient(t, dir, 1)
		c.SetStartedAt(gen)
		if err := c.InitSpool(filepath.Join(dir, "outbox")); err != nil {
			t.Fatal(err)
		}
		return c
	}
	closeClient := func(c *Client) {
		if err := c.spool.Close(); err != nil {
			t.Fatal(err)
		}
	}
	send := func(c *Client, id string, seq int64) []byte {
		t.Helper()
		e := protocol.DaemonEvent{Type: "agent_text", SessionID: "thread-a", EventID: id, Text: "fixture answer", Resync: true}
		frames, ok := c.appendPreparedOutboundUntil(&e, nil)
		if !ok || len(frames) != 1 || frames[0].seq != seq {
			t.Fatalf("expected seq %d, got count %d and high %d", seq, len(frames), c.seqCtr)
		}
		return frames[0].data
	}
	a := open(100)
	send(a, "jsonl:0123456789abcdef:4:0", 1)
	a.onRegisterAck(protocol.RegisterAckMessage{Status: "ok", SupportsEventAck: true})
	tail := send(a, "jsonl:0123456789abcdef:5:0", 2)
	a.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 100, UpToSeq: 1})
	closeClient(a)
	b := open(101)
	for _, ack := range []protocol.EventAckMessage{{DaemonGeneration: 100, UpToSeq: 2}, {DaemonGeneration: 101, UpToSeq: 3}} {
		b.handleEventAck(ack)
		if len(b.outBuf) != 1 || b.outBuf[0].seq != 2 || !bytes.Equal(b.outBuf[0].data, tail) || b.ackedSeq != 1 {
			t.Fatal("lost or altered unconfirmed tail")
		}
	}
	send(b, "jsonl:0123456789abcdef:6:0", 3)
	b.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 101, UpToSeq: 3})
	closeClient(b)
	c := open(102)

	if len(c.outBuf) != 0 || c.seqCtr != 0 {
		t.Fatal("acknowledged frames restored")
	}
	send(c, "codex:2:part:e091329d0833137d:final:b7ee2726de6ca823", 1)
	usage := protocol.DaemonEvent{Type: "agent_text", SessionID: "thread-a", EventID: "codex:2:usage:thread-a:native-a:32c44c69dd9dc963", Resync: true, Usage: &protocol.ContextUsage{TotalTokens: 10}}
	if got, ok := c.appendPreparedOutboundUntil(&usage, nil); !ok || len(got) != 1 || got[0].seq != 2 {
		t.Fatal("native usage missing")
	}
	c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 102, UpToSeq: 2})
	closeClient(c)
	d := open(103)
	defer closeClient(d)
	usage.EventID = "codex:3:usage:thread-a:native-a:32c44c69dd9dc963"
	final := protocol.DaemonEvent{Type: "agent_text", SessionID: "thread-a", EventID: "codex:3:part:e091329d0833137d:final:b7ee2726de6ca823", Text: "fixture answer", Resync: true}
	for _, e := range []protocol.DaemonEvent{usage, final} {
		if got, ok := d.appendPreparedOutboundUntil(&e, nil); !ok || len(got) != 0 || d.seqCtr != 0 {
			t.Fatal("acknowledged fact replayed")
		}
	}
	final.Text = "different answer"
	final.EventID = "codex:3:part:e091329d0833137d:final:aaaaaaaaaaaaaaaa"
	if got, ok := d.appendPreparedOutboundUntil(&final, nil); !ok || len(got) != 1 || got[0].seq != 1 {
		t.Fatal("conflicting snapshot suppressed")
	}
}
