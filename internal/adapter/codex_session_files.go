package adapter

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/sessionfile"
	"github.com/pocketctl/pocketctl/internal/turn"
)

// CodexFileWitness is scoped to one admitted terminal/desktop tailer. It never
// uses chat text, command output or view_image inputs as evidence.
type CodexFileWitness struct {
	session string
	active  string
}

func (w *CodexFileWitness) Observe(sessionID string, lines []string, submit func(sessionfile.Evidence) bool) {
	for _, line := range lines {
		// Most rollout records are text, receipt or token payloads. Avoid decoding
		// a second copy of these (in particular, inline image response data).
		if !strings.Contains(line, `"session_meta"`) && !strings.Contains(line, `"task_started"`) &&
			!strings.Contains(line, `"task_complete"`) && !strings.Contains(line, `"turn_aborted"`) &&
			!strings.Contains(line, `"patch_apply_end"`) && !strings.Contains(line, `"FileChange"`) &&
			!(strings.Contains(line, `"CommandExecution"`) && strings.Contains(line, "cat ")) &&
			!strings.Contains(line, `"ImageGeneration"`) && !strings.Contains(line, `"image_gen.generation"`) {
			continue
		}
		var raw codexLine
		if json.Unmarshal([]byte(line), &raw) != nil {
			continue
		}
		if raw.Type == "session_meta" {
			var meta struct {
				ID     string `json:"id"`
				Parent string `json:"parent_thread_id"`
				Source string `json:"thread_source"`
			}
			w.session, w.active = "", ""
			if json.Unmarshal(raw.Payload, &meta) == nil && meta.ID == sessionID && meta.Parent == "" && meta.Source != "subagent" {
				w.session = meta.ID
			}
			continue
		}
		if raw.Type != "event_msg" || w.session == "" || w.session != sessionID {
			continue
		}
		var p struct {
			Type    string                      `json:"type"`
			Thread  string                      `json:"thread_id"`
			Turn    string                      `json:"turn_id"`
			Call    string                      `json:"call_id"`
			Success bool                        `json:"success"`
			Status  string                      `json:"status"`
			Changes map[string]codexPatchChange `json:"changes"`
			Item    struct {
				Type       string                      `json:"type"`
				ID         string                      `json:"id"`
				Status     string                      `json:"status"`
				Changes    map[string]codexPatchChange `json:"changes"`
				Kind       string                      `json:"kind"`
				SavedPath  string                      `json:"savedPath"`
				Command    json.RawMessage             `json:"command"`
				Cwd        string                      `json:"cwd"`
				Exit       *int                        `json:"exit_code"`
				LegacyPath string                      `json:"saved_path"`
				Failure    json.RawMessage             `json:"failure"`
			} `json:"item"`
		}
		if json.Unmarshal(raw.Payload, &p) != nil || p.Thread != "" && p.Thread != sessionID {
			continue
		}
		switch p.Type {
		case "task_started":
			w.active = p.Turn
			continue
		case "turn_aborted", "task_complete":
			if p.Turn == "" || p.Turn == w.active {
				w.active = ""
			}
			continue
		}
		if p.Turn == "" || p.Turn != w.active {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, raw.Timestamp)
		if err != nil {
			continue
		}
		ev := sessionfile.Evidence{Session: sessionID, Turn: turn.LogicalTurnID(AgentCodex, sessionID, "", "native", p.Turn), At: at}
		switch p.Type {
		case "patch_apply_end":
			if !p.Success || p.Status != "completed" || p.Call == "" {
				continue
			}
			ev.Call = p.Call
		case "item_completed":
			if p.Thread != sessionID || p.Item.Status != "completed" || p.Item.ID == "" {
				continue
			}
			ev.Call = p.Item.ID
			switch p.Item.Type {
			case "CommandExecution":
				if file, ok := sessionfile.ShellDocument(ev, p.Item.Command, p.Item.Cwd, p.Item.Exit); ok {
					submit(file)
				}
				continue
			case "FileChange":
				p.Changes = p.Item.Changes
			case "ImageGeneration", "Extension":
				path := p.Item.LegacyPath
				if p.Item.Type == "Extension" {
					if p.Item.Kind != "image_gen.generation" {
						continue
					}
					path = p.Item.SavedPath
				}
				if path != "" && (len(p.Item.Failure) == 0 || string(p.Item.Failure) == "null") {
					ev.Path, ev.GeneratedImage = path, true
					submit(ev)
				}
				continue
			default:
				continue
			}
		default:
			continue
		}
		if len(p.Changes) > 256 {
			continue
		}
		for name, change := range p.Changes {
			file := ev
			file.Path = name
			switch change.Type {
			case "add", "create":
				if change.Content == nil || change.MovePath != "" {
					continue
				}
				file.Expected = sessionfile.SHA([]byte(*change.Content))
			case "update", "modify":
				file.Updated = true
				if change.UnifiedDiff != nil {
					file.PostImage = sessionfile.NativePostImage(*change.UnifiedDiff)
				}
				if change.MovePath != "" {
					file.MovedFrom = name
				}
				if change.UnifiedDiff == nil && change.MovePath == "" {
					continue
				}
				if change.MovePath != "" {
					file.Path = change.MovePath
				}
			default:
				continue
			}
			submit(file)
		}
	}
}
