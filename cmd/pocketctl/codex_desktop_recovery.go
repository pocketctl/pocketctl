package main

import (
	"path/filepath"
	"sort"
	"strings"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// The caller has already matched the previous daemon, Relay and account.
// Inspect only prior busy read-only Desktop sessions, outside the fresh-file
// window too. Avoid a full history walk per ID, and skip ambiguous mirrors.
func confirmedEmptyDesktopSessions(previous []daemon.SessionState) []string {
	candidates := map[string]string{}
	for _, old := range previous {
		if old.Agent == adapter.AgentCodexDesktop && old.Source == "observer" &&
			old.ControlMode == protocol.ControlLegacyReadOnly && old.Status == protocol.StatusBusy && old.SessionID != "" {
			candidates[old.SessionID] = old.Cwd
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	paths := map[string]string{}
	const prefixLen = len("rollout-2006-01-02T15-04-05-")
	for _, root := range adapter.CodexSessionsDirs() {
		files, err := filepath.Glob(filepath.Join(root, "????", "??", "??", "rollout-????-??-??T??-??-??-*.jsonl"))
		if err != nil {
			return nil
		}
		for _, path := range files {
			id := strings.TrimSuffix(filepath.Base(path)[prefixLen:], ".jsonl")
			if _, ok := candidates[id]; !ok {
				continue
			}
			if _, duplicate := paths[id]; duplicate {
				delete(candidates, id)
				continue
			}
			paths[id] = path
		}
	}
	var verified []string
	for id, cwd := range candidates {
		if path := paths[id]; path != "" && adapter.EmptyCodexDesktopRollout(path, id, cwd) {
			verified = append(verified, id)
		}
	}
	sort.Strings(verified)
	return verified
}
