package session

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// CodexFileWorktree checks a locally approved additional root. Membership
// must be reciprocal: an unrelated checkout can point its .git at a real
// repository without being one of that repository's registered worktrees.
func (sm *SessionManager) CodexFileWorktree(workspace, candidate string) bool {
	sm.mu.RLock()
	policy := sm.cwdPolicy
	sm.mu.RUnlock()
	canonical, err := filepath.EvalSymlinks(candidate)
	if err != nil || canonical != candidate || !filepath.IsAbs(candidate) ||
		candidate == "/" || candidate == workspace || policy == nil ||
		!policy.contains(candidate) || !policy.contains(workspace) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	git := func(dir string, args ...string) string {
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = dir
		// Do not inherit GIT_DIR, GIT_WORK_TREE, config overrides or pagers.
		cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C"}
		cmd.WaitDelay = time.Second
		out, err := cmd.Output()
		if err != nil || len(out) > 1<<20 {
			return ""
		}
		return string(out)
	}
	common := git(workspace, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if common == "" || !filepath.IsAbs(common) ||
		git(candidate, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel") != common+candidate+"\n" {
		return false
	}
	list := git(workspace, "worktree", "list", "--porcelain", "-z")
	for _, entry := range strings.Split(list, "\x00\x00") {
		if strings.HasPrefix(entry, "worktree "+candidate+"\x00") &&
			!strings.Contains(entry, "\x00prunable") {
			return true
		}
	}
	return false
}
