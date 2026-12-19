package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// The caller holds the home launch lock and this thread's operation lock.
// An explicit local preset may reuse existing full access. Changing an
// existing remote thread's permissions also requires the daemon's opt-in.
func (c *codexCoordinator) confirmTerminalResumeFullAccess(ctx context.Context, id string, generation uint64) (codexRuntimeClient, error) {
	client, current, ok := c.backendClient()
	if !ok || current != generation || c.recoveryProject || c.teamProject || c.transferBlocked(id) || c.peerOwnsTerminalThread(id) {
		return nil, errors.New("Codex thread owner changed before resume permission verification")
	}
	if c.threadBusy(id, generation, false) || c.isCodexObserverOrSubagent(id) {
		return nil, errors.New("cannot apply Codex resume permissions to a busy or observed thread")
	}
	if _, adopted := c.adoptedThreads.Load(id); adopted {
		return nil, errors.New("cannot change the permissions of an adopted Codex thread")
	}
	c.sm.mu.RLock()
	policy := c.sm.remotePermission
	ps := c.sm.sessions[id]
	foreign := c.sm.codexExecWriterActiveLocked(id)
	if ps != nil {
		b, _ := ps.Backend.(*CodexAppServerBackend)
		foreign = foreign || ps.Agent != adapter.AgentCodex || ps.Source == "observer" || (ps.CodexHomeID != "" && ps.CodexHomeID != c.codexHomeID) || (ps.Backend != nil && (b == nil || b.coord != c))
	}
	c.sm.mu.RUnlock()
	if foreign {
		return nil, errors.New("Codex resume permissions belong to another thread owner")
	}

	c.subscribeMu.Lock()
	_, subscribed := c.subscribed[id]
	_, subscribing := c.subscribing[id]
	c.subscribeMu.Unlock()
	if subscribing {
		return nil, errors.New("Codex is still attaching the selected thread")
	}
	if _, fenced := c.transferFences.LoadOrStore(id, true); fenced {
		return nil, errors.New("Codex thread handoff is still in progress")
	}
	defer c.transferFences.Delete(id)

	var expected codexTransferThread
	if err := client.Call(ctx, "thread/read", map[string]any{"threadId": id, "includeTurns": false}, &expected); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(expected.Thread.Cwd) || (c.projectCwd != "" && normalizeCwd(expected.Thread.Cwd) != normalizeCwd(c.projectCwd)) || (expected.Thread.Status.Type != "idle" && expected.Thread.Status.Type != "notLoaded") {
		return nil, errors.New("cannot verify an idle native Codex thread and its workspace")
	}
	history, err := expected.history(c.codexHome, id)
	if err != nil {
		return nil, err
	}
	attached, confirmed := false, false
	defer func() {
		if attached && !confirmed && !subscribed {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			_ = client.Call(cleanup, "thread/unsubscribe", map[string]string{"threadId": id}, nil)
		}
	}()
	resume := func() (*protocol.PermissionConfig, error) {
		var result struct {
			codexTransferThread
			codexNativeConfigFields
		}
		if err := client.Call(ctx, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, &result); err != nil {
			return nil, err
		}
		attached = true
		actual, err := result.history(c.codexHome, id)
		if err != nil || !os.SameFile(actual, history) || result.Thread.Cwd != expected.Thread.Cwd {
			return nil, errors.New("Codex returned a different thread during resume permission verification")
		}
		settings := adoptedNativePermission(result.codexNativeConfigFields)
		if result.Thread.Status.Type != "idle" || settings == nil || adapter.ValidatePermissionConfig(adapter.AgentCodex, settings) != nil {
			return nil, errors.New("Codex did not report effective resume permissions")
		}
		return settings, nil
	}
	currentPermissions, err := resume()
	if err != nil {
		return nil, err
	}
	if currentPermissions.ApprovalPolicy == "never" && currentPermissions.SandboxMode == "danger-full-access" {
		confirmed = true
		c.markSubscribed(id)
		return client, nil
	}

	request := &protocol.PermissionConfig{Agent: adapter.AgentCodex, Preset: "full_access", DangerousBypass: true}
	if err := adapter.ValidateRemotePermissionConfigWithPolicy(adapter.AgentCodex, request, policy); err != nil {
		return nil, err
	}
	if c.threadBusy(id, generation, true) {
		return nil, errors.New("cannot change Codex permissions while another terminal or operation may hold the selected thread")
	}
	if err := client.Call(ctx, "thread/settings/update", map[string]any{
		"threadId": id, "approvalPolicy": "never", "sandboxPolicy": map[string]string{"type": "dangerFullAccess"},
	}, nil); err != nil {
		return nil, fmt.Errorf("Codex rejected the requested resume permissions: %w", err)
	}
	currentPermissions, err = resume()
	if err != nil {
		return nil, err
	}
	if currentPermissions.ApprovalPolicy != "never" || currentPermissions.SandboxMode != "danger-full-access" {
		return nil, errors.New("Codex did not confirm full access on the selected thread")
	}
	confirmed = true
	c.markSubscribed(id)
	return client, nil
}
