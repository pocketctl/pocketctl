package session

import (
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/sessionfile"
)

func TestCodexFilesRequireLiveManagedTurn(t *testing.T) {
	p := newCodexProjection(1)
	raw := json.RawMessage(`{"threadId":"s","turnId":"t","item":{"type":"fileChange","status":"completed","id":"c","changes":[{"kind":{"type":"add"},"path":"doc.md","diff":"hello"},{"kind":{"type":"delete"},"path":"old.md","diff":"gone"},{"kind":{"type":"update","move_path":"new.html"},"path":"old.html","diff":"patch"}]}}`)
	var got []sessionfile.Evidence
	submit := func(e sessionfile.Evidence) bool { got = append(got, e); return true }
	start := codexapp.Inbound{Method: "turn/started", Params: json.RawMessage(`{"threadId":"s","turn":{"id":"t","status":"inProgress"}}`)}
	p.ProjectHistorical(start)
	p.observeFileItem(raw, time.Now(), submit)
	if len(got) > 0 {
		t.Fatal("historical turn gained file rights")
	}
	p.Project(start)
	p.observeFileItem(raw, time.Now(), submit)
	p.observeFileItem(raw, time.Now(), submit) // replayed native completion, no new generation
	p.observeFileItem(json.RawMessage(`{"threadId":"s","turnId":"t","item":{"type":"imageGeneration","status":"completed","id":"img","savedPath":"img.png","failure":null}}`), time.Now(), submit)
	p.Project(codexapp.Inbound{Method: "turn/completed", Params: json.RawMessage(`{"threadId":"s","turn":{"id":"t","status":"interrupted"}}`)})
	p.observeFileItem(raw, time.Now(), submit)
	if len(got) != 3 || got[0].Expected != sessionfile.SHA([]byte("hello")) || got[1].Path != "new.html" || got[2].Path != "img.png" {
		t.Fatalf("%+v", got)
	}
}

func TestCodexFilesAuthorizedRoots(t *testing.T) {
	root := t.TempDir()
	work := t.TempDir()
	canonical, _ := filepath.EvalSymlinks(work)
	p, err := NewCwdPolicy([]string{root, work})
	if err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	sm.SetCwdPolicy(p)
	for _, agent := range []string{adapter.AgentCodex, adapter.AgentCodexDesktop} {
		sm.sessions["s"] = &ProcessState{SessionID: "s", Agent: agent, Cwd: root, Source: "observer", WorktreePath: work}
		if _, ok := sm.GetDocumentCaptureRoot("s"); ok {
			t.Fatal("legacy root granted")
		}
		if got, _, ok := sm.ResolveCodexFileRoot("s", false); !ok || got != canonical {
			t.Fatalf("worktree root: %v %v", got, ok)
		}
	}
	sm.collaborationBindings = map[string]collaborationNativeBinding{"b": {NativeSessionID: "s"}}
	if _, _, ok := sm.ResolveCodexFileRoot("s", false); ok {
		t.Fatal("team session granted")
	}
}

func TestCodexFileWorktreeMembership(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main, extra, unrelated := filepath.Join(root, "main"), filepath.Join(root, "linked tree"), filepath.Join(root, "other")
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s %s", out, err)
		}
	}
	git("init", main)
	git("-C", main, "-c", "user.email=fixture@example.org", "-c", "user.name=fixture", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "fixture")
	git("-C", main, "worktree", "add", "--detach", extra)
	git("init", unrelated)
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	policy, err := NewCwdPolicy([]string{main})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	if sm.CodexFileWorktree(main, extra) {
		t.Fatal("outside policy")
	}
	policy, err = NewCwdPolicy([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	if !sm.CodexFileWorktree(main, extra) || !sm.CodexFileWorktree(extra, main) || sm.CodexFileWorktree(main, unrelated) {
		t.Fatal("wrong worktree")
	}
}

func TestCodexFileManagedShell(t *testing.T) {
	p := newCodexProjection(1)
	raw := json.RawMessage("{\"threadId\":\"s\",\"turnId\":\"t\",\"item\":{\"id\":\"c\",\"type\":\"commandExecution\",\"status\":\"completed\",\"exitCode\":0,\"cwd\":\"/repo\",\"command\":\"cat > r.md <<'EOF'\\nhello\\nEOF\"}}")
	var got []sessionfile.Evidence
	submit := func(e sessionfile.Evidence) bool { got = append(got, e); return true }
	p.observeFileItem(raw, time.Now(), submit)
	if len(got) != 0 {
		t.Fatal("inactive")
	}
	p.Project(codexNotification("turn/started", "{\"threadId\":\"s\",\"turn\":{\"id\":\"t\",\"status\":\"inProgress\"}}"))
	p.observeFileItem(raw, time.Now(), submit)
	p.observeFileItem(raw, time.Now(), submit)
	if len(got) != 1 || got[0].Path != "/repo/r.md" || got[0].Expected != sessionfile.SHA([]byte("hello\n")) {
		t.Fatalf("%+v", got)
	}
}

func TestCodexFileLinkedTurnUsesFinalLinksOnly(t *testing.T) {
	lines := []string{
		"{\"type\":\"session_meta\",\"payload\":{\"id\":\"s\",\"cwd\":\"/repo\"}}",
		"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"t\",\"last_agent_message\":\"**[打开交互设计稿](/wt/index.html)** · [评审说明](README.md) ![图](./a%20b.png) [ext](https://example.org/repo/out.md)\"}}",
		"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"t2\",\"last_agent_message\":\"/wt/index.html [same](other/README.md)\"}}",
		"{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"turn_id\":\"wrong\",\"last_agent_message\":\"[x](README.md)\"}}",
	}
	for target, want := range map[string]string{"/wt/index.html": "t", "/repo/README.md": "t", "/repo/a b.png": "t", "/repo/out.md": "", "/repo/other/README.md": "t2"} {
		if got := linkedTurn(strings.NewReader(strings.Join(lines, "\n")+"\n"), "s", target); got != want {
			t.Fatalf("%q: %q", target, got)
		}
	}
}
