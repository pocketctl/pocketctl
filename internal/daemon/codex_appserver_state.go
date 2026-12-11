package daemon

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
)

// CodexDispatchHandoff retains native ACK identities for the enclosing runtime.
// A terminal fingerprint and timestamp pin retries to the original event.
type CodexDispatchHandoff struct {
	Scope  string               `json:"scope"`
	Inputs []CodexDispatchInput `json:"inputs"`
}

type CodexDispatchInput struct {
	GuardTUIEpoch bool      `json:"guard_tui_epoch,omitempty"`
	TUIEpoch      string    `json:"tui_epoch,omitempty"`
	TUI           bool      `json:"tui,omitempty"`
	TUIItem       string    `json:"tui_item,omitempty"`
	Session       string    `json:"session"`
	NativeTurn    string    `json:"native_turn"`
	RequestID     string    `json:"request_id"`
	MessageID     string    `json:"message_id"`
	RootID        string    `json:"root_id"`
	PromptHash    string    `json:"prompt_hash"`
	AcceptedAt    time.Time `json:"accepted_at"`
	TerminalAt    time.Time `json:"terminal_at,omitzero"`
	CertificateID string    `json:"certificate_id,omitempty"`
	Gap           string    `json:"gap,omitempty"`
}

const maxCodexHandoffBytes = 128 << 10

type CodexThreadTransfer struct {
	Generation uint64 `json:"generation"`
	Path       string `json:"path"`
	Cwd        string `json:"cwd"`
}

type CodexAppServerState struct {
	RequiredReader       string                         `json:"required_reader,omitempty"`
	GenerationFloor      uint64                         `json:"generation_floor,omitempty"`
	Dispatch             *CodexDispatchHandoff          `json:"dispatch,omitempty"`
	Cwd                  string                         `json:"cwd,omitempty"`
	CodexHomeID          string                         `json:"codex_home_id,omitempty"`
	CodexHome            string                         `json:"codex_home,omitempty"`
	PID                  int                            `json:"pid"`
	ProcessStartIdentity string                         `json:"process_start_identity,omitempty"`
	ProcessExecutable    string                         `json:"process_executable,omitempty"`
	OwnerPID             int                            `json:"owner_pid"`
	Endpoint             string                         `json:"endpoint"`
	RemoteURI            string                         `json:"remote_uri"`
	PrivateStdio         bool                           `json:"private_stdio,omitempty"`
	Binary               string                         `json:"binary"`
	Version              string                         `json:"version"`
	SchemaHash           string                         `json:"schema_hash,omitempty"`
	Generation           uint64                         `json:"generation"`
	Leases               map[string]agentcontrol.Lease  `json:"leases,omitempty"`
	Threads              []string                       `json:"threads,omitempty"`
	PendingTransfers     map[string]CodexThreadTransfer `json:"pending_transfers,omitempty"`
	ReleasedThreads      []string                       `json:"released_threads,omitempty"`
	DetachedThreads      []string                       `json:"detached_threads,omitempty"`
	UpdatedAt            time.Time                      `json:"updated_at"`
}

func CodexAppServerStatePath() string {
	home, _ := config.HomeDir()
	return filepath.Join(home, ".pocketctl", "codex-app-server.state")
}

func WriteCodexAppServerState(state *CodexAppServerState) error {
	return WriteCodexAppServerStateAt(CodexAppServerStatePath(), state)
}

func WriteCodexAppServerStateAt(path string, state *CodexAppServerState) error {
	if state == nil {
		return fmt.Errorf("codex app-server state is nil")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	if len(state.PendingTransfers) > 0 || len(state.ReleasedThreads) > 0 || state.GenerationFloor > state.Generation {
		copy := *state
		copy.RequiredReader = CodexTerminalReader()
		state = &copy
	}
	raw, err := json.Marshal(state)
	if state.Dispatch != nil && len(raw) > maxCodexHandoffBytes {
		// Leave room for the mandatory process/lease registry in older readers.
		// An omitted optional ACK recovers as an unbound observation.
		base := *state
		base.Dispatch = nil
		raw, err = json.Marshal(&base)
	}
	if err != nil {
		return err
	}
	if len(raw) > maxCodexHandoffBytes {
		return fmt.Errorf("Codex handoff exceeds %d bytes; preserved previous state", maxCodexHandoffBytes)
	}
	tmp, err := os.CreateTemp(dir, ".codex-app-server.state-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	return syncStateDirectory(dir)
}

func ReadCodexAppServerState() (*CodexAppServerState, error) {
	return ReadCodexAppServerStateAt(CodexAppServerStatePath())
}

func ReadCodexAppServerStateAt(path string) (*CodexAppServerState, error) {
	lstat, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !lstat.Mode().IsRegular() || !stateFileHasPrivatePermissions(lstat) || !stateFileOwnedByCurrentUser(lstat) {
		return nil, fmt.Errorf("codex app-server state must be a private regular file (0600)")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	fstat, err := file.Stat()
	if err != nil || !os.SameFile(lstat, fstat) || !fstat.Mode().IsRegular() || !stateFileHasPrivatePermissions(fstat) || !stateFileOwnedByCurrentUser(fstat) {
		return nil, fmt.Errorf("codex app-server state changed while opening")
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxCodexHandoffBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxCodexHandoffBytes {
		return nil, fmt.Errorf("Codex handoff exceeds %d bytes", maxCodexHandoffBytes)
	}
	after, err := os.Lstat(path)
	if err != nil || !os.SameFile(fstat, after) {
		return nil, fmt.Errorf("codex app-server state changed while reading")
	}
	var state CodexAppServerState
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, err
	}
	if state.RequiredReader != "" && state.RequiredReader != CodexTerminalReader() {
		return nil, fmt.Errorf("unsupported Codex terminal handoff reader")
	}
	return &state, nil
}

func RemoveCodexAppServerState() error {
	err := os.Remove(CodexAppServerStatePath())
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
