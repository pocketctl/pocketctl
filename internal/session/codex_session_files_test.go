package session

import (
	"encoding/json"
	"path/filepath"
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
