package agentcontrol

import "strings"

// A pinned native TUI bypasses npm's codex.js trampoline. Pass the same
// package-manager flags to Codex while keeping the original installation root.
func codexNPMReleaseEnvironment(env []string, root string) []string {
	manager := "CODEX_MANAGED_BY_NPM"
	out := make([]string, 0, len(env)+2)
	for _, pair := range env {
		key, value, _ := strings.Cut(pair, "=")
		switch key {
		case "CODEX_MANAGED_BY_BUN", "CODEX_MANAGED_BY_NPM", "CODEX_MANAGED_BY_PNPM", "CODEX_MANAGED_BY_VITE_PLUS", "CODEX_MANAGED_PACKAGE_ROOT":
			continue
		case "npm_config_user_agent":
			if strings.Contains(value, "bun/") {
				manager = "CODEX_MANAGED_BY_BUN"
			}
		case "npm_execpath":
			if strings.Contains(value, "bun") {
				manager = "CODEX_MANAGED_BY_BUN"
			}
		}
		out = append(out, pair)
	}
	return append(out, manager+"=1", "CODEX_MANAGED_PACKAGE_ROOT="+root)
}
