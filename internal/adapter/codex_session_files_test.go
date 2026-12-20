package adapter

import (
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/sessionfile"
	"github.com/pocketctl/pocketctl/internal/turn"
)

func TestCodexFileWitnessNativeRollout(t *testing.T) {
	for _, source := range []string{"codex_cli_rs", "Codex Desktop"} {
		t.Run(source, func(t *testing.T) {
			t.Setenv("POCKETCTL_CODEX_EDITED_FILES", "off")
			var w CodexFileWitness
			var got []sessionfile.Evidence
			line := func(payload string) string {
				return `{"timestamp":"2026-12-18T10:00:00.100Z","type":"event_msg","payload":` + payload + `}`
			}
			start := line(`{"type":"task_started","turn_id":"turn1"}`)
			add := line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"FileChange","status":"completed","id":"call1","changes":{"/project/a.md":{"type":"add","content":"hello"}},"stdout":"","stderr":""}}`)
			var lines = []string{
				start, add,
				`{"type":"session_meta","payload":{"id":"sid","originator":"` + source + `"}}`,
				add, start, add,
				line(`{"type":"patch_apply_end","success":true,"turn_id":"turn1","call_id":"call2","status":"completed","changes":{"old.html":{"type":"update","unified_diff":"x","move_path":"new.html"}}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"ImageGeneration","status":"completed","id":"img1","saved_path":"/project/pic.png"}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"Extension","kind":"image_gen.generation","status":"completed","id":"img-new","savedPath":"/project/native.png","failure":null,"result":"inline image data must never be inspected"}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"Extension","kind":"image_gen.generation","status":"completed","id":"img-failed","savedPath":"/project/rejected.png","failure":{"message":"failed"}}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"Extension","kind":"image_gen.other","status":"completed","id":"img-other","savedPath":"/project/other.png","result":"image_gen.generation"}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"ImageView","status":"completed","id":"img2","path":"/project/view.png"}}`),
				line(`{"type":"item_completed","thread_id":"other","turn_id":"turn1","item":{"type":"ImageGeneration","status":"completed","id":"img3","saved_path":"/project/pic.png"}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"ImageGeneration","status":"failed","id":"img4","saved_path":"/project/pic.png"}}`),
				line(`{"type":"item_completed","thread_id":"sid","turn_id":"turn1","item":{"type":"CommandExecution","status":"completed","id":"cmd","command":"echo hi > out.md"}}`),
				line(`{"type":"agent_message","message":"[a.md](a.md)"}`),
				line(`{"type":"patch_apply_end","success":false,"turn_id":"turn1","call_id":"c3","status":"completed","changes":{"secret.md":{"type":"add","content":"hello"}}}`),
				line(`{"type":"turn_aborted","turn_id":"turn1"}`), add,
			}
			w.Observe("sid", lines, func(e sessionfile.Evidence) bool { got = append(got, e); return true })
			if len(got) != 4 || got[0].Expected != sessionfile.SHA([]byte("hello")) || got[1].Path != "new.html" || !got[2].GeneratedImage || !got[3].GeneratedImage || got[3].Path != "/project/native.png" {
				t.Fatalf("%+v", got)
			}
			for _, e := range got {
				if e.Session != "sid" || e.Turn != turn.LogicalTurnID("codex", "sid", "", "native", "turn1") || e.At.Year() != 2026 || e.At.Nanosecond() != int(100*time.Millisecond) {
					t.Fatalf("lost witness identity: %+v", e)
				}
			}
		})
	}
}

func TestCodexFileShellRollout(t *testing.T) {
	var w CodexFileWitness
	var got []sessionfile.Evidence
	lines := []string{
		"{\"type\":\"session_meta\",\"payload\":{\"id\":\"sid\"}}",
		"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"t\"}}",
		"{\"timestamp\":\"2026-12-18T10:00:00Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"turn_id\":\"t\",\"thread_id\":\"sid\",\"item\":{\"id\":\"cmd\",\"type\":\"CommandExecution\",\"command\":[\"/bin/zsh\",\"-lc\",\"cat > README.md <<'END'\\n# view\\nEND\"],\"exit_code\":0,\"status\":\"completed\",\"cwd\":\"file:///repo/ui\"}}}",
	}
	w.Observe("sid", lines, func(e sessionfile.Evidence) bool { got = append(got, e); return true })
	if len(got) != 1 || got[0].Path != "/repo/ui/README.md" || got[0].Expected != sessionfile.SHA([]byte("# view\n")) {
		t.Fatalf("%+v", got)
	}
}
