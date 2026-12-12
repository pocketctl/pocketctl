package protocol

// ComputerUseReport is a closed, portable diagnostic. Never add paths, session
// identifiers, plugin metadata, raw RPC errors or application/page content.
type ComputerUseReport struct {
	Generation    string `json:"generation"`
	CodexVersion  string `json:"codex_version"`
	Origin        string `json:"origin"`
	Home          string `json:"home"`
	CodexHome     string `json:"codex_home"`
	Profile       string `json:"profile"`
	Plugin        string `json:"plugin"`
	PluginVersion string `json:"plugin_version"`
	Desktop       string `json:"desktop"`
	Chrome        string `json:"chrome"`
	Last          string `json:"last"`
	Unpaired      int    `json:"unpaired_results"`
	CanRetry      bool   `json:"can_retry"`
}

// ComputerUseRetry only identifies the original binding. The daemon recovers
// the workspace and account from trusted state. No task or approval is copied.
type ComputerUseRetry struct {
	SourceID   string `json:"source_id"`
	Generation string `json:"generation"`
}
