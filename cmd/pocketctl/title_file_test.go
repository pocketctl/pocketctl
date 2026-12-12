package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

const (
	titleQuestion = `{"type":"event_msg","payload":{"type":"user_message","message":"question"}}` + "\n"
	titleAnswer   = `{"type":"event_msg","payload":{"type":"agent_message","message":"answer"}}` + "\n"
)

func TestTitleFileReadsOnlyNewCompleteLinesFromResolvedPath(t *testing.T) {
	// There is no matching filename for a second resolution.
	root := t.TempDir()
	t.Setenv("CODEX_HOME", root)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("source", root, 0, "", "idle", adapter.AgentCodex)
	source := titleFile{path: filepath.Join(root, "direct.jsonl")}
	if err := os.WriteFile(source.path, []byte(titleQuestion+titleAnswer[:12]), 0600); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", root)
	if source.offset != int64(len(titleQuestion)) || source.lines != 1 || source.user != "question" || !sm.NeedsTitleMessages("source") {
		t.Fatalf("partial answer advanced cursor %+v", source)
	}
	f, err := os.OpenFile(source.path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(titleAnswer[12:]); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", root)
	if source.lines != 2 || sm.NeedsTitleMessages("source") {
		t.Fatal("delayed pair was not queued")
	}
	// Native renames remain authoritative after fallback was queued.
	e := protocol.DaemonEvent{Type: "session_title_update", SessionID: "source", Title: "renamed", TitleSource: "codex"}
	sm.ObserveNativeTitle(e)
	if sm.NeedsTitleMessages("source") || sm.NeedsTitleMessages("missing") {
		t.Fatal("unexpected fallback")
	}
}

func TestTitleFileRecoversAnotherHomeWithoutMixingPairs(t *testing.T) {
	primary, extra := t.TempDir(), t.TempDir()
	t.Setenv("CODEX_HOME", primary)
	t.Setenv("POCKETCTL_CODEX_HOMES", extra)
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("source", primary, 0, "", "idle", adapter.AgentCodex)
	source := titleFile{path: filepath.Join(primary, "initial.jsonl")}
	if err := os.WriteFile(source.path, []byte(titleQuestion), 0600); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", primary)
	if err := os.Remove(source.path); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(extra, "sessions", "2026", "12", "11")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-12-11T00-00-00-source.jsonl")
	if err := os.WriteFile(path, []byte(titleAnswer), 0600); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", primary)
	if source.path != path || source.user != "" || source.assistant != "answer" || !sm.NeedsTitleMessages("source") {
		t.Fatalf("mixed source files %+v", source)
	}
	// Replace the inode, simulating rotation. Keep the 500-line extraction cap.
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("{}\n", 499)+titleQuestion+titleAnswer), 0600); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", primary)
	if source.lines != 500 || source.user != "question" || !sm.NeedsTitleMessages("source") {
		t.Fatalf("prefix limit %+v", source)
	}
}

func BenchmarkCollectedTitle(b *testing.B) {
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("source", "/example", 0, "", "idle", adapter.AgentCodex)
	sm.GenerateTitle("source", "question", "answer")
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if sm.NeedsTitleMessages("source") {
			b.Fatal("unexpected title lookup")
		}
	}
}

func TestTitleFileAcceptsCompleteJSONWithoutFinalNewline(t *testing.T) {
	root := t.TempDir()
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("source", root, 0, "", "idle", adapter.AgentCodex)
	source := titleFile{path: filepath.Join(root, "direct.jsonl")}
	data := strings.Repeat("{}\n", 498) + strings.TrimSuffix(titleQuestion, "\n")
	if err := os.WriteFile(source.path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", root)
	if source.user != "question" || source.lines != 499 || !sm.NeedsTitleMessages("source") {
		t.Fatalf("first record %+v", source)
	}
	f, err := os.OpenFile(source.path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("\r\n" + strings.TrimSuffix(titleAnswer, "\n")); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	source.collect(sm, adapter.AgentCodex, "source", root)
	if source.lines != 500 || sm.NeedsTitleMessages("source") {
		t.Fatalf("complete final answer lost %+v", source)
	}
}

func TestTitleFileSkipsOversizedRecordAcrossPolls(t *testing.T) {
	root := t.TempDir()
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("source", root, 0, "", "idle", adapter.AgentCodex)
	source := titleFile{path: filepath.Join(root, "direct.jsonl")}
	write := func(data string) {
		t.Helper()
		f, err := os.OpenFile(source.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.WriteString(data); err != nil {
			t.Fatal(err)
		}
		source.collect(sm, adapter.AgentCodex, "source", root)
	}
	// The assistant arrives after a multi-megabyte tool result. No bytes of
	// that result should be reread or interpreted as a separate message.
	prefix := strings.Repeat("{}\n", 497) + titleQuestion + `{"type":"response_item","data":"` + strings.Repeat("x", 2<<20)
	write(prefix)
	if source.offset != int64(len(prefix)) || source.lines != 498 || source.user != "question" {
		t.Fatalf("oversized partial offset=%d lines=%d", source.offset, source.lines)
	}
	write("more")
	if source.offset != int64(len(prefix)+4) || source.lines != 498 {
		t.Fatalf("continued oversized partial offset=%d lines=%d", source.offset, source.lines)
	}
	write("\"}\n" + titleAnswer)
	if source.lines != 500 || sm.NeedsTitleMessages("source") {
		t.Fatalf("lost answer after oversized record at line %d", source.lines)
	}
}
