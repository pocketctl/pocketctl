package session

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/sessionfile"
)

// ResolveCodexFileRoot is local to capture and confirmation. A retry may restore
// metadata after a restart, after verifying the private ID record. Never start,
// resume or write to the observed native application.
func (sm *SessionManager) ResolveCodexFileRoot(id string, retry bool) (string, string, bool) {
	if retry && !sm.EnsureSessionLoaded(id) {
		return "", "", false
	}
	sm.mu.RLock()
	ps := sm.sessions[id]
	if ps == nil || ps.desktopLookupOnly ||
		(ps.Agent != adapter.AgentCodex && ps.Agent != adapter.AgentCodexDesktop) ||
		(ps.Agent == adapter.AgentCodexDesktop && ps.Source != "observer") {
		sm.mu.RUnlock()
		return "", "", false
	}
	home := ps.CodexHomeID
	sm.mu.RUnlock()
	sm.collaborationMu.Lock()
	for _, binding := range sm.collaborationBindings {
		if binding.NativeSessionID == id {
			sm.collaborationMu.Unlock()
			return "", "", false
		}
	}
	sm.collaborationMu.Unlock()
	root, ok := sm.authorizedDocumentRoot(id, true)
	if !ok {
		return "", "", false
	}
	var output string
	for _, profile := range adapter.CodexHomeProfiles() {
		if home == profile.ID {
			output = filepath.Join(profile.Home, "generated_images", id)
			break
		}
	}
	return root, output, true
}

// Only live app-server item/completed notifications from an admitted,
// explicitly started turn are authority. A literal shell write must prove the complete
// post-image. Hydration, diffs and mentions never grant file access.
func (p *codexProjection) observeFileItem(raw json.RawMessage, received time.Time, submit func(sessionfile.Evidence) bool) {
	if !bytes.Contains(raw, []byte(`"fileChange"`)) && !bytes.Contains(raw, []byte(`"imageGeneration"`)) &&
		!(bytes.Contains(raw, []byte(`"commandExecution"`)) && bytes.Contains(raw, []byte("cat "))) {
		return
	}
	var params struct {
		Thread string `json:"threadId"`
		Turn   string `json:"turnId"`
		Item   struct {
			Type      string          `json:"type"`
			ID        string          `json:"id"`
			Status    string          `json:"status"`
			SavedPath string          `json:"savedPath"`
			Failure   json.RawMessage `json:"failure"`
			Command   json.RawMessage `json:"command"`
			Cwd       string          `json:"cwd"`
			Exit      *int            `json:"exitCode"`
			Changes   []codexFileEdit `json:"changes"`
		} `json:"item"`
	}
	if json.Unmarshal(raw, &params) != nil || params.Turn == "" || params.Thread == "" || params.Item.Status != "completed" || params.Item.ID == "" {
		return
	}
	p.mu.Lock()
	current := p.liveFileTurn[params.Thread] == params.Turn && p.mark(p.key("session-file", params.Thread, params.Turn, params.Item.ID))
	p.mu.Unlock()
	if !current {
		return
	}
	ev := sessionfile.Evidence{Session: params.Thread, Turn: logicalCodexTurnID(params.Thread, params.Turn), Call: params.Item.ID, At: received}
	switch params.Item.Type {
	case "commandExecution":
		if file, ok := sessionfile.ShellDocument(ev, params.Item.Command, params.Item.Cwd, params.Item.Exit); ok {
			submit(file)
		}
	case "fileChange":
		if len(params.Item.Changes) > 256 {
			return
		}
		for _, change := range params.Item.Changes {
			file := ev
			file.Path = change.Path
			move := change.Kind.MovePath
			if move == "" {
				move = change.MovePath
			}
			switch change.Kind.Type {
			case "add", "create":
				if move != "" {
					continue
				}
				file.Expected = sessionfile.SHA([]byte(change.Diff))
			case "update", "modify":
				file.Updated = true
				file.PostImage = sessionfile.NativePostImage(change.Diff)
				if move != "" {
					file.MovedFrom = change.Path
				}
				if move != "" {
					file.Path = move
				} else if change.Diff == "" {
					continue
				}
			default:
				continue
			}
			submit(file)
		}
	case "imageGeneration":
		if params.Item.SavedPath != "" && (len(params.Item.Failure) == 0 || string(params.Item.Failure) == "null") {
			ev.GeneratedImage, ev.Path = true, params.Item.SavedPath
			submit(ev)
		}
	}
}

func (sm *SessionManager) ObserveCodexFiles(w *adapter.CodexFileWitness, id string, lines []string, exited bool) {
	if sm.CodexFiles == nil || len(lines) == 0 {
		return
	}
	w.Observe(id, lines, func(ev sessionfile.Evidence) bool {
		if sm.CodexAppServerOwnsInput(id) {
			return false
		}
		ev.ExitedRollout = exited
		return sm.CodexFiles.Submit(ev)
	})
}

func (sm *SessionManager) IsCodexEvent(e protocol.DaemonEvent) bool {
	if e.Agent == adapter.AgentCodex || e.Agent == adapter.AgentCodexDesktop || e.SubAgentType == adapter.AgentCodex {
		return true
	}
	agent, _ := sm.GetSessionAgent(e.SessionID)
	return agent == adapter.AgentCodex || agent == adapter.AgentCodexDesktop
}
