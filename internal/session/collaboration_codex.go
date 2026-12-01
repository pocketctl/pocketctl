package session

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func (sm *SessionManager) restoreConfiguredCollaborationCodex(ctx context.Context, auth *protocol.CollaborationAuthorization, id string, policy *CwdPolicy) error {
	if auth.RequestedConfig == nil {
		return nil
	}
	p, err := collaborationRecordPath(adapter.AgentCodex, id)
	if err != nil {
		return err
	}
	info, err := os.Lstat(p)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
		return ErrCollaborationBinding
	}
	data, err := os.ReadFile(p)
	var record collaborationNativeRecord
	if err != nil || json.Unmarshal(data, &record) != nil || record.Version != 1 {
		return ErrCollaborationBinding
	}
	b := record.Binding
	roots := policy.Roots()
	if len(roots) == 0 || b.FreshCallID != "" || record.Cwd != collaborationWorkspace(roots[0], b.directoryKey()) || b.NativeSessionID != id || b.Agent != adapter.AgentCodex || b.BindingID != auth.BindingID || b.TeamSessionID != auth.TeamSessionID || b.BindingRevision != auth.BindingRevision || b.OfferID != auth.OfferID || b.OfferRevision != auth.OfferRevision || b.OwnerUserID != auth.OwnerUserID || b.DaemonID != auth.DaemonID || b.ConfigRevision != auth.ConfigRevision || b.ConfigHash != auth.ConfigHash {
		return ErrCollaborationBinding
	}
	if _, err = sm.validateTeamConfig(ctx, auth, adapter.AgentCodex); err != nil {
		return err
	}
	path, err := adapter.ResolveJSONLPathFor(adapter.AgentCodex, id, record.Cwd)
	if err != nil {
		return ErrCollaborationBinding
	}
	profile, ok := adapter.CodexHomeProfileForPath(path)
	meta, proof := adapter.ReadCodexRolloutMetadata(path)
	if !ok || !proof || meta.ID != id || meta.Originator != "pocketctl" || meta.IsSubagent || meta.ThreadSource == "subagent" || normalizeCwd(meta.Cwd) != normalizeCwd(record.Cwd) {
		return ErrCollaborationBinding
	}
	provider := sm.CodexRuntimeProvider()
	coord, err := provider.projectCoordinatorForHome(record.Cwd, profile.ID)
	if err != nil {
		return err
	}
	binary, version, err := provider.resolve()
	if err != nil {
		return err
	}
	caps, err := provider.probe(ctx, binary, version)
	if err != nil {
		return err
	}
	if _, err = coord.ensureStarted(ctx, binary, version, caps); err != nil {
		return err
	}
	if !coord.durableDaemonProjectThread(id) {
		return ErrCollaborationBinding
	}
	client, generation, ok := coord.backendClient()
	if !ok {
		return ErrCollaborationBinding
	}
	// The native thread lock joins any in-progress asynchronous hydration. This
	// resumes the original thread without submitting a user turn or replaying Call.
	coord.subscribeTerminalThread(ctx, client, generation, id, newCodexProjection(generation))
	if receipt := sm.TeamConfigReceipt(ctx, auth, id); receipt == nil || receipt.ConfigHash != auth.ConfigHash {
		return ErrCollaborationBinding
	}
	return nil
}

// Only local ownership records plus immutable rollout provenance may restore
// a Team thread's settings. Native history or a remote envelope alone cannot.
func (c *codexCoordinator) teamResumeParams(id string) (map[string]any, *protocol.PermissionConfig) {
	params := map[string]any{"threadId": id}
	if !c.durableDaemonProjectThread(id) {
		return params, nil
	}
	p, err := collaborationRecordPath(adapter.AgentCodex, id)
	if err != nil {
		return params, nil
	}
	info, err := os.Lstat(p)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
		return params, nil
	}
	data, err := os.ReadFile(p)
	var record collaborationNativeRecord
	if err != nil || json.Unmarshal(data, &record) != nil || record.Version != 1 || record.Cwd != c.projectCwd {
		return params, nil
	}
	b := record.Binding
	if b.NativeSessionID != id || b.Agent != adapter.AgentCodex || b.ConfigRevision <= 0 || b.RuntimeModel == "" || b.BindingID == "" || filepath.Base(c.projectCwd) != fmt.Sprintf("%x", sha256.Sum256([]byte(b.directoryKey())))[:24] {
		return params, nil
	}
	config := protocol.TeamRuntimeConfig{Model: b.RuntimeModel, PermissionProfile: b.RuntimePermission}
	if b.RuntimeEffort != "" {
		config.ReasoningEffort = &b.RuntimeEffort
	}
	if config.Hash() != b.ConfigHash {
		return params, nil
	}
	permission, err := teamPermission(adapter.AgentCodex, b.RuntimePermission)
	if err != nil {
		return params, nil
	}
	params["model"] = b.RuntimeModel
	if b.RuntimeEffort != "" {
		params["config"] = map[string]any{"model_reasoning_effort": b.RuntimeEffort}
	}
	applyCodexPermissionParams(params, permission)
	return params, permission
}

// Stock Codex bounds each application value to 1,000 approximate tokens at
// four UTF-8 bytes per token; larger values silently lose their middle before
// reaching the model. Its BTreeMap orders the original fragments by source key.
const codexAdditionalContextValueBytes = 4000

func codexAdditionalContext(envelope string, freshTeam bool) map[string]map[string]string {
	const tag = memorycontext.CodexDeveloperItemTag
	if !freshTeam || len(envelope) <= codexAdditionalContextValueBytes {
		return map[string]map[string]string{tag: {"kind": "application", "value": envelope}}
	}
	entries := make(map[string]map[string]string)
	for part := 1; len(envelope) > 0; part++ {
		end := len(envelope)
		if end > codexAdditionalContextValueBytes {
			end = codexAdditionalContextValueBytes
			for !utf8.RuneStart(envelope[end]) {
				end--
			}
			// Keep complete lines, JSON fields and normal words together. A single
			// oversized scalar can span fragments; every original byte is retained.
			prefix := envelope[:end]
			if i := strings.LastIndexByte(prefix, '\n'); i >= 0 {
				end = i + 1
			} else if i := strings.LastIndex(prefix, `,"`); i >= 0 {
				end = i + 1
			} else if i := strings.LastIndexAny(prefix, ", \t"); i >= 0 {
				end = i + 1
			}
		}
		key := fmt.Sprintf("%s%06d", memorycontext.CodexTeamFragmentTagPrefix, part)
		entries[key] = map[string]string{"kind": "application", "value": envelope[:end]}
		envelope = envelope[end:]
	}
	return entries
}

type codexTeamFirstTurnKey struct{}

type codexTeamFirstTurn struct {
	threadID   string
	cwd        string
	client     codexRuntimeClient
	generation uint64
}

// A stock app-server can start or steer. Only a newly created, privately owned
// Team thread with no previous turn may receive a frozen Team payload this way.
func (b *CodexAppServerBackend) freshTeamRuntime() bool {
	if b == nil || b.coord == nil {
		return false
	}
	c := b.coord
	c.mu.Lock()
	defer c.mu.Unlock()
	r := c.runtime
	return c.teamProject && !c.shuttingDown && r != nil && r.PrivateStdio && r.Endpoint == "" && r.RemoteURI == "" && r.Client == b.client && c.generation == b.generation &&
		c.runtimeCapabilities.Managed() && c.runtimeCapabilities.AtomicContext && !c.runtimeCapabilities.IdleOnlyContext && c.runtimeCapabilities.SchemaHash != "" && c.schemaHash == c.runtimeCapabilities.SchemaHash && c.version == c.runtimeCapabilities.Version
}

func (b *CodexAppServerBackend) checkTeamThreadIdle(ctx context.Context, threadID string, first bool) error {
	var result struct {
		Thread struct {
			ID, Cwd string
			Status  struct{ Type string }
			Turns   []json.RawMessage
		}
	}
	if err := b.client.Call(ctx, "thread/read", map[string]any{"threadId": threadID, "includeTurns": first}, &result); err != nil {
		return fmt.Errorf("verify Codex Team thread: %w", err)
	}
	t := result.Thread
	if t.ID != threadID || t.Cwd == "" || normalizeCwd(t.Cwd) != normalizeCwd(b.coord.projectCwd) {
		return ErrCollaborationBinding
	}
	if t.Status.Type != "idle" || first && (t.Turns == nil || len(t.Turns) != 0) {
		return ErrCollaborationSessionBusy
	}
	return nil
}

// Read the previous registration independently of the Relay's supplied ID. Reacquiring
// a detached native thread must succeed before its idle status can authorize rotation.
func (sm *SessionManager) previousCodexTeamThread(ctx context.Context, auth *protocol.CollaborationAuthorization, root string) (collaborationNativeBinding, error) {
	var record collaborationNativeRecord
	id := auth.PreviousNativeSessionID
	path, err := collaborationRecordPath(adapter.AgentCodex, id)
	if err != nil {
		return record.Binding, ErrCollaborationBinding
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
		return record.Binding, ErrCollaborationBinding
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &record) != nil || record.Version != 1 {
		return record.Binding, ErrCollaborationBinding
	}
	b := record.Binding
	if b.Agent != adapter.AgentCodex || b.NativeSessionID != id || b.BindingID != auth.BindingID || b.TeamSessionID != auth.TeamSessionID || b.OwnerUserID != auth.OwnerUserID || b.DaemonID != auth.DaemonID || b.OfferID != auth.OfferID || b.BindingRevision != auth.BindingRevision || b.OfferRevision != auth.OfferRevision || b.CodeAttempt != "" || record.Cwd != collaborationWorkspace(root, b.directoryKey()) {
		return b, ErrCollaborationBinding
	}
	provider := sm.CodexRuntimeProvider()
	coord, err := provider.projectCoordinator(record.Cwd)
	if err != nil {
		return b, err
	}
	binary, version, err := provider.resolve()
	if err != nil {
		return b, err
	}
	caps, err := provider.probe(ctx, binary, version)
	if err != nil {
		return b, err
	}
	if _, err = coord.ensureStarted(ctx, binary, version, caps); err != nil {
		return b, err
	}
	client, generation, ok := coord.backendClient()
	if !ok || !coord.durableDaemonProjectThread(id) {
		return b, ErrCollaborationBinding
	}
	backend := newCodexAppServerBackend(sm, coord, client, generation)
	current, release, err := backend.beginThreadOperation(ctx, id, true)
	if err != nil {
		return b, err
	}
	defer release()
	if !current.freshTeamRuntime() || coord.currentTurn(id) != "" {
		return b, ErrCollaborationSessionBusy
	}
	return b, current.checkTeamThreadIdle(ctx, id, false)
}

// A Relay retry after daemon restart must not create a second worker if the
// first native acknowledgement was lost. Keep the claim on success/uncertainty.
func reserveCodexTeamCall(callID string) (func() error, error) {
	home, err := config.HomeDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(home, ".pocketctl", "collaboration-codex-calls")
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrCollaborationBinding
	}
	path := filepath.Join(dir, fmt.Sprintf("%x", sha256.Sum256([]byte(callID))))
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		return nil, ErrCollaborationDuplicateCall
	}
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	d, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	if err = errors.Join(d.Sync(), d.Close()); err != nil {
		return nil, err
	}
	return func() error { return os.Remove(path) }, nil
}

// Prove the stock runtime refuses another process the exact writer, before
// registering this thread or exposing Team material. The catalog runtime is
// already initialized on the same local account with no Team Context.
func (b *CodexAppServerBackend) verifyTeamWriter(ctx context.Context, id string) error {
	peer, _, err := b.sm.CodexRuntimeProvider().coordinatorForHomeID(b.coord.codexHomeID)
	if err != nil {
		return err
	}
	if peer == b.coord || !b.freshTeamRuntime() {
		return ErrCollaborationBinding
	}
	b.coord.mu.Lock()
	if b.coord.runtime == nil || b.coord.runtime.Client != b.client || b.coord.generation != b.generation {
		b.coord.mu.Unlock()
		return ErrCollaborationBinding
	}
	primaryPID, binary, version, schema := b.coord.runtime.PID, b.coord.binary, b.coord.version, b.coord.schemaHash
	b.coord.mu.Unlock()
	peer.mu.Lock()
	runtime := peer.runtime
	valid := runtime != nil && runtime.Client != nil && runtime.PID > 0 && runtime.PID != primaryPID && codexRuntimeCompatible(peer.binary, peer.version, peer.schemaHash, binary, version, schema)
	var client codexRuntimeClient
	generation := peer.generation
	if valid {
		client = runtime.Client
	}
	peer.mu.Unlock()
	if !valid {
		return ErrCollaborationBinding
	}
	other := newCodexAppServerBackend(b.sm, peer, client, generation)
	release, err := other.reserveGeneration()
	if err != nil {
		return err
	}
	defer release()
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	err = client.Call(check, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, nil)
	if codexAdoptionRPCReason(id, err) == "active_writer" {
		return nil
	}
	if err == nil {
		b.sm.CodexRuntimeProvider().sharedTeamWriters.Store([3]string{binary, version, schema}, struct{}{})
		_ = client.Call(check, "thread/unsubscribe", map[string]string{"threadId": id}, nil)
	}
	return fmt.Errorf("%w: Codex did not prove exclusive native Team thread ownership", ErrCollaborationBinding)
}

// The successor is already native-acknowledged. Release only the replaced
// Call's single-thread private app-server; its immutable local registration,
// native history and source directory remain available to delayed export.
func (sm *SessionManager) releaseRotatedCodexTeamRuntime(ctx context.Context, prior collaborationNativeBinding, root string) {
	if prior.FreshCallID == "" {
		return // Older providers may share their project runtime with other threads.
	}
	sm.mu.RLock()
	ps := sm.sessions[prior.NativeSessionID]
	var backend *CodexAppServerBackend
	if ps != nil && ps.Cwd == collaborationWorkspace(root, prior.directoryKey()) {
		backend, _ = ps.Backend.(*CodexAppServerBackend)
	}
	sm.mu.RUnlock()
	if backend == nil || !backend.freshTeamRuntime() {
		return
	}
	coord := backend.coord
	threads := coord.managedThreadSnapshot()
	if len(threads) != 1 || threads[0] != prior.NativeSessionID {
		return
	}
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	current, unlock, err := backend.beginThreadOperation(check, prior.NativeSessionID, false)
	if err != nil {
		return
	}
	if !current.freshTeamRuntime() || coord.threadInUse(prior.NativeSessionID, current.generation) ||
		current.checkTeamThreadIdle(check, prior.NativeSessionID, false) != nil ||
		coord.releaseThread(check, prior.NativeSessionID, current.client, current.generation) != nil {
		unlock()
		return
	}
	coord.mu.Lock()
	coord.shuttingDown = true
	coord.mu.Unlock()
	unlock() // shutdown joins background subscriptions that also take this lock.
	if err := coord.shutdown(); err != nil {
		slog.Warn("release replaced Codex Team runtime", "session", prior.NativeSessionID, "error", err)
		return
	}
	provider := sm.CodexRuntimeProvider()
	provider.projectsMu.Lock()
	defer provider.projectsMu.Unlock()
	for key, project := range provider.projects {
		if project == coord {
			if err := coord.removeState(); err != nil {
				slog.Warn("remove replaced Codex Team runtime state", "session", prior.NativeSessionID, "error", err)
			}
			delete(provider.projects, key)
			return
		}
	}
}
