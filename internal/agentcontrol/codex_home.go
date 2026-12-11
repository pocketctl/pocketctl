package agentcontrol

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/pocketctl/pocketctl/internal/codexhome"
)

// ResolveCodexHome normalizes one Codex configuration root for stable runtime
// identity. Existing symlinks are resolved so aliases and daemon configuration
// cannot accidentally create two runtimes for the same directory.
func ResolveCodexHome(path, userHome string) (string, error) {
	return codexhome.Resolve(path, userHome)
}

// CodexHomeID is an opaque, path-derived identifier. The raw home path never
// crosses the local launcher control protocol or the Relay connection.
func CodexHomeID(resolvedHome string) string {
	return codexhome.ID(resolvedHome)
}

// CodexHomeIDFromEnvironment returns the managed-runtime identity selected by
// one Codex invocation's environment.
func CodexHomeIDFromEnvironment(env []string) (string, error) {
	return codexhome.IDFromEnvironment(env)
}

// Resolve a relative CODEX_HOME against the invocation directory once. The
// metadata reader and TUI can use different working directories afterwards.
func codexLauncherHomeEnvironment(env []string, cwd string) ([]string, error) {
	var home, userHome string
	for _, item := range env {
		if value, ok := strings.CutPrefix(item, "CODEX_HOME="); ok {
			home = value
		}
		if value, ok := strings.CutPrefix(item, "HOME="); ok {
			userHome = value
		}
	}
	if home == "" || filepath.IsAbs(home) {
		return env, nil
	}
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	if home != "~" && !strings.HasPrefix(home, "~/") && !strings.HasPrefix(home, `~\`) {
		home = filepath.Join(cwd, home)
	}
	path, err := ResolveCodexHome(home, userHome)
	if err != nil {
		return nil, err
	}
	return setEnv(env, "CODEX_HOME", path), nil
}
