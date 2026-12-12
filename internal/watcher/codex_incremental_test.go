package watcher

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexHistorySweepBoundsAndCatchesLostWrites(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CODEX_HOME", root)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	now := time.Date(2026, 12, 11, 23, 59, 59, 0, time.Local)
	oldDir := filepath.Join(root, "sessions", "2025", "01", "01")
	for i := 0; i < 2*codexHistoryEntriesPerScan+1; i++ {
		writeRollout(t, oldDir, fmt.Sprintf("rollout-%d.jsonl", i), "{}", now.Add(-time.Hour))
	}
	// An incomplete active file must still be retried across midnight, even
	// while a much older directory spans several discovery passes.
	recentDir := filepath.Join(root, "sessions", "2026", "12", "11")
	writeRollout(t, recentDir, "rollout-partial.jsonl", "{}", now)
	lastDir := filepath.Join(root, "sessions", "2026", "12", "10")
	meta := func(id string) string {
		return fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"originator":"Codex Desktop"}}`+"\n", id)
	}
	late := writeRollout(t, lastDir, "rollout-late.jsonl", meta("late"), now.Add(-time.Hour))
	cw := NewCodexSessionWatcher()
	defer cw.closeHistoryDir()
	cw.scan(now)
	if got := drainEvents(cw.eventsCh); len(got) != 0 {
		t.Fatal(got)
	}
	writeRollout(t, recentDir, "rollout-partial.jsonl", meta("active"), now.Add(time.Second))
	if err := os.Chtimes(late, now.Add(time.Second), now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	// No notification; the sample is intentionally much older than the normal
	// freshness window by the time reconciliation reaches it.
	cw.scan(now.Add(codexScanInterval))
	if got := drainEvents(cw.eventsCh); len(got) != 1 || got[0].Session.SessionID != "active" || cw.historyDir == nil {
		t.Fatalf("active priority / changed work budget: %+v", got)
	}
	cw.scan(now.Add(7 * time.Minute))
	if got := drainEvents(cw.eventsCh); len(got) != 0 || cw.historyDir == nil {
		t.Fatalf("large directory was not paged: %+v", got)
	}
	cw.scan(now.Add(8 * time.Minute))
	if got := drainEvents(cw.eventsCh); len(got) != 1 || got[0].Session.SessionID != "late" {
		t.Fatalf("lost old-directory append: %+v", got)
	}
	cw.scan(now.Add(9 * time.Minute))
	if got := drainEvents(cw.eventsCh); len(got) != 0 {
		t.Fatalf("repeated discovery: %+v", got)
	}
}

func TestCodexWatcherActiveNotificationBeforePolling(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CODEX_HOME", root)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	t.Setenv("POCKETCTL_CODEX_REPLAY_LOOKBACK", "0")
	dir := filepath.Join(root, "sessions", time.Now().AddDate(0, 0, -5).Format("2006/01/02"))
	file := writeRollout(t, dir, "rollout-active.jsonl", "", time.Now())
	// One complete discovery acts as a barrier for the preceding watch.
	writeRollout(t, dir, "rollout-ready.jsonl", `{"type":"session_meta","payload":{"id":"ready","originator":"Codex Desktop"}}`+"\n", time.Now())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cw := NewCodexSessionWatcher()
	if err := cw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	wait := func(id string) {
		t.Helper()
		select {
		case ev := <-cw.Events():
			if ev.Session.SessionID != id {
				t.Fatal(ev)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no discovery before 5-second poll", id)
		}
	}
	wait("ready")
	if err := os.WriteFile(file, []byte(`{"type":"session_meta","payload":{"id":"active","originator":"Codex Desktop"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	wait("active")
}

func TestCodexChildLateAppendRotationAndReplayBoundary(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollout-child.jsonl")
	line := func(text string) string {
		return fmt.Sprintf(`{"type":"event_msg","payload":{"type":"agent_message","message":%q}}`+"\n", text)
	}
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(path, line("before")+line("history"))
	child, err := NewCodexReplaySubAgentTailer(path, "child", "root", adapter.AgentCodex, time.Time{}, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer child.tailer.Close()
	appendText := func(text string) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(text); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	appendText(line("live") + strings.TrimSuffix(line("late"), "\n"))
	events, err := child.TailNewLines()
	if err != nil || len(events) != 2 || events[0].Text != "history" || !events[0].Resync || events[1].Text != "live" || events[1].Resync {
		t.Fatalf("boundary %+v %v", events, err)
	}
	seen := map[string]bool{}
	check := func(want string) {
		t.Helper()
		events, err := child.TailNewLines()
		if err != nil || len(events) != 1 || events[0].Text != want || events[0].Resync || events[0].SessionID != "root" {
			t.Fatalf("wanted %s %+v %v", want, events, err)
		}
		if id := events[0].EventID; id == "" || seen[id] {
			t.Fatalf("line ID reused for %s: %s", want, id)
		} else {
			seen[id] = true
		}
		if more, err := child.TailNewLines(); err != nil || len(more) != 0 {
			t.Fatalf("duplicate %+v %v", more, err)
		}
	}
	appendText("\n")
	check("late")
	write(path, line("short"))
	check("short")
	write(path+".new", line("replacement"))
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	check("replacement")
}

func TestIdleCodexChildWakesWithoutSupervisorRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollout-child.jsonl")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	child, err := NewCodexReplaySubAgentTailer(path, "child", "root", adapter.AgentCodex, time.Time{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	wake := make(chan struct{})
	out := make(chan protocol.DaemonEvent, 2)
	go func() { defer close(done); child.RunWithNotifications(ctx, out, wake) }()
	for i := 0; i < 6; i++ {
		select {
		case wake <- struct{}{}:
		case <-time.After(time.Second):
			t.Fatal("tailer exited on idle")
		}
	}
	if err := os.WriteFile(path, []byte(`{"type":"event_msg","payload":{"type":"agent_message","message":"late"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case wake <- struct{}{}:
	case <-time.After(time.Second):
		t.Fatal("tailer lost wakeup")
	}
	select {
	case event := <-out:
		if event.Text != "late" {
			t.Fatal(event)
		}
	case <-time.After(time.Second):
		t.Fatal("late append was not emitted")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("tailer did not stop")
	}
}
