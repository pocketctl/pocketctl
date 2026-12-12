package ws

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func spoolClient(t *testing.T, path string) *Client {
	t.Helper()
	c := NewClient("", "", "test", nil, nil, nil, nil, quietLogger())
	if err := c.InitSpool(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.spool.Close() })
	return c
}

func enqueueSpoolText(t *testing.T, c *Client, body string) []byte {
	t.Helper()
	_, data, ok := c.appendOutbound(&protocol.DaemonEvent{Type: "agent_text", Text: body})
	if !ok {
		t.Fatal("enqueue failed")
	}
	return data
}

func checkSpoolTail(t *testing.T, path string, want []bufferedEvent) {
	t.Helper()
	got, err := loadSpool(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		t.Fatalf("restored %d events, want %d", len(got), len(want))
	}
	for i := range got {
		if got[i].seq != want[i].seq || !bytes.Equal(got[i].data, want[i].data) {
			t.Fatalf("changed wire bytes or sequence at index %d", i)
		}
	}
}

func TestSpoolPartialACKKeepsTailInPlace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.log")
	c := spoolClient(t, path)
	c.startedAt = 42
	first := enqueueSpoolText(t, c, "confirmed-private")
	for range 63 {
		enqueueSpoolText(t, c, strings.Repeat("x", 900))
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := append([]bufferedEvent(nil), c.outBuf[1:]...)
	c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 42, UpToSeq: 1})
	c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 42, UpToSeq: 1})
	c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 41, UpToSeq: 64})
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	start := len(first) + 1
	if len(raw) != len(original) || !bytes.Equal(raw[start:], original[start:]) || len(bytes.TrimSpace(raw[:start])) != 0 {
		t.Fatal("partial ACK must erase just the confirmed prefix without moving the live tail")
	}
	checkSpoolTail(t, path, want)
	if err := c.spool.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := spoolClient(t, path)
	if restarted.ackedSeq != 1 || restarted.seqCtr != 64 || restarted.outBytes != len(original)-start-len(want) {
		t.Fatalf("restart ack=%d seq=%d bytes=%d", restarted.ackedSeq, restarted.seqCtr, restarted.outBytes)
	}
	enqueueSpoolText(t, restarted, "new")
	restarted.trimOutbound(61)
	restarted.trimOutbound(19)
	checkSpoolTail(t, path, restarted.outBuf)
	restarted.trimOutbound(65)
	if info, err := os.Stat(path); err != nil || info.Size() != 0 {
		t.Fatalf("full ACK did not release spool: %v, %v", info, err)
	}
	enqueueSpoolText(t, restarted, "after-drain")
	checkSpoolTail(t, path, restarted.outBuf)
}

func TestSpoolAppendAfterInterruptedWrite(t *testing.T) {
	for _, tail := range []string{`{"seq":5,"type":"agen`, string(ev(5, "complete").data)} {
		path := filepath.Join(t.TempDir(), "events.log")
		seed := string(ev(4, "previous").data) + "\n" + tail
		if err := os.WriteFile(path, []byte(seed), 0600); err != nil {
			t.Fatal(err)
		}
		c := spoolClient(t, path)
		enqueueSpoolText(t, c, "survive-first-append")
		checkSpoolTail(t, path, c.outBuf)
		c.trimOutbound(4)
		checkSpoolTail(t, path, c.outBuf)
	}
}

func TestSpoolSlidingWindowStaysBounded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.log")
	c := spoolClient(t, path)
	payload := strings.Repeat("x", 3200)
	for range 48 {
		enqueueSpoolText(t, c, payload)
	}
	for seq := int64(1); seq <= 200; seq++ {
		enqueueSpoolText(t, c, payload)
		c.trimOutbound(seq)
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Size() > 2*int64(c.outBytes+len(c.outBuf)) {
			t.Fatalf("file grew to %d for %d live bytes", info.Size(), c.outBytes)
		}
		if seq%11 == 0 {
			checkSpoolTail(t, path, c.outBuf)
		}
	}
	checkSpoolTail(t, path, c.outBuf)
}

func TestSpoolFailedAppendWithOldPadding(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.log")
	c := spoolClient(t, path)
	// Leave a blank first record from a previous run.
	for range 3 {
		enqueueSpoolText(t, c, "same-size")
	}
	c.trimOutbound(1)
	if err := c.spool.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := spoolClient(t, path)
	// Simulate a failed write of exactly the padding length. The size alone
	// cannot tell us that the in-memory tail is missing from the file.
	if err := restarted.spool.f.Close(); err != nil {
		t.Fatal(err)
	}
	enqueueSpoolText(t, restarted, "same-size")
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	restarted.spool.f = f
	restarted.trimOutbound(2)
	checkSpoolTail(t, path, restarted.outBuf)
}

func TestSpoolFailedCompactionPreservesUnconfirmedTail(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.log")
	c := spoolClient(t, path)
	for range 4 {
		enqueueSpoolText(t, c, strings.Repeat("x", 40<<10))
	}
	if err := os.Mkdir(path+".tmp", 0700); err != nil {
		t.Fatal(err)
	}
	c.trimOutbound(3)
	got, err := loadSpool(path)
	if err != nil || len(got) == 0 || got[len(got)-1].seq != 4 {
		t.Fatalf("lost tail after interrupted compaction: length=%d err=%v", len(got), err)
	}
	if err := os.Remove(path + ".tmp"); err != nil {
		t.Fatal(err)
	}
	enqueueSpoolText(t, c, "survives")
	c.trimOutbound(4)
	checkSpoolTail(t, path, c.outBuf)
}
