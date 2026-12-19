package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/pocketctl/pocketctl/internal/daemon"
)

func TestConfirmedEmptyDesktopSessionsRequiresExactPriorObserverAndCompleteFile(t *testing.T) {
	home, mirror := t.TempDir(), t.TempDir()
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_HOMES", mirror)
	var previous []daemon.SessionState
	add := func(id string) string {
		previous = append(previous, daemon.SessionState{SessionID: id, Agent: "codex-desktop", Source: "observer", ControlMode: "legacy_read_only", Cwd: "/project", Status: "busy"})
		return `{"type":"session_meta","payload":{"id":"` + id + `","cwd":"/project","originator":"Codex Desktop","thread_source":"user"}}`
	}
	write := func(root, id, content string) {
		t.Helper()
		dir := filepath.Join(root, "sessions", "2026", "12", "18")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "rollout-2026-12-18T08-28-09-"+id+".jsonl"), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(home, "empty", add("empty")+"\n")
	write(home, "managed", add("managed")+"\n")
	previous[len(previous)-1].ControlMode = "managed"
	write(home, "partial", add("partial"))
	write(home, "activity", add("activity")+"\n"+`{"type":"event_msg","payload":{"type":"task_started"}}`+"\n")
	write(home, "truncated", add("truncated")+"\n{")
	write(home, "changed", add("changed")+"\n")
	previous[len(previous)-1].Cwd = "/other"
	write(home, "wrong", add("different")+"\n")
	add("wrong")
	add("missing")
	line := add("mirror") + "\n"
	write(home, "mirror", line)
	write(mirror, "mirror", line+"additional data\n")
	if got := confirmedEmptyDesktopSessions(previous); !slices.Equal(got, []string{"empty"}) {
		t.Fatalf("unsafe retirement: %q", got)
	}
}
