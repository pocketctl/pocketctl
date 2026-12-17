package watcher

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
)

func TestResumePTYTailerSkipsForwardedLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	before := `{"type":"user","message":{"role":"user","content":"first"}}`
	after := `{"type":"user","message":{"role":"user","content":"second"}}`
	if err := os.WriteFile(path, []byte(before+"\n"+after+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	tailer, err := ResumePTYTailer(path, adapter.AgentClaude, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer tailer.Close()
	if tailer.ForwardedLine() != 1 {
		t.Fatal("lost cursor on second handoff")
	}
	_, lines, err := tailer.TailNewLines()
	if err != nil || len(lines) != 1 || lines[0] != after {
		t.Fatalf("unexpected resumed batch: %v %v", lines, err)
	}
}
