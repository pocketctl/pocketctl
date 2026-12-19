package session

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
)

const (
	codexAdmissionTTL        = 5 * time.Minute
	codexAdmissionMaxThreads = 1024
	codexAdmissionMaxBytes   = 256 * 1024
	codexAdmissionTotalBytes = 16 * 1024 * 1024
)

type codexAdmissionFrame struct {
	message  codexapp.Inbound
	received time.Time
}

type codexAdmissionPending struct {
	created time.Time
	checked time.Time
	frames  []codexAdmissionFrame
	bytes   int
}

func codexAdmissionIdentity(message codexapp.Inbound) (string, bool) {
	var params struct {
		ThreadID string `json:"threadId"`
		Thread   struct {
			ID        string `json:"id"`
			Ephemeral bool   `json:"ephemeral"`
		} `json:"thread"`
	}
	if json.Unmarshal(message.Params, &params) != nil {
		return "", false
	}
	if params.ThreadID != "" {
		return params.ThreadID, message.Method == "thread/started" && params.Thread.Ephemeral
	}
	return params.Thread.ID, message.Method == "thread/started" && params.Thread.Ephemeral
}

type codexAdmissionClass uint8

const (
	codexAdmissionUnknown codexAdmissionClass = iota
	codexAdmissionUserThread
	codexAdmissionSubagent
)

// A durable subagent rollout belongs to the parent's watcher, even if the
// app-server also publishes status notifications addressed to the child ID.
func (c *codexCoordinator) classifyAdmission(id string) codexAdmissionClass {
	if c.admissionProbe != nil {
		if c.admissionProbe(id) {
			return codexAdmissionUserThread
		}
		return codexAdmissionUnknown
	}
	if c.sm == nil {
		return codexAdmissionUnknown
	}
	c.sm.mu.RLock()
	ps := c.sm.sessions[id]
	owned := ps != nil && ps.Source == "daemon" && ps.Agent == adapter.AgentCodex && ps.Backend != nil
	observer := ps != nil && ps.Source == "observer"
	c.sm.mu.RUnlock()
	if meta, ok := codexThreadMetadata(id); ok {
		if meta.ThreadSource == "subagent" {
			return codexAdmissionSubagent
		}
		if !observer && adapter.ClassifyCodexOrigin(meta).AgentType != adapter.AgentCodexDesktop {
			c.sm.RememberCodexFork(c.codexHomeID, id, meta.ForkedFromID)
			return codexAdmissionUserThread
		}
		return codexAdmissionUnknown
	}
	if owned {
		return codexAdmissionUserThread
	}
	return codexAdmissionUnknown
}

func codexThreadMetadata(id string) (adapter.CodexRolloutMetadata, bool) {
	path, err := adapter.ResolveJSONLPathFor(adapter.AgentCodex, id, "")
	if err != nil {
		return adapter.CodexRolloutMetadata{}, false
	}
	meta, ok := adapter.ReadCodexRolloutMetadata(path)
	return meta, ok && meta.ID == id
}

func (c *codexCoordinator) admissionAllowed(id string) bool {
	if id == "" {
		return true
	}
	if c.transferAdmissionBlocked(id) || c.peerOwnsTerminalThread(id) {
		return false
	}
	if _, fenced := c.adopting.Load(id); fenced {
		return false
	}
	// Retirement overrides cached admission: an owned empty thread's rollout
	// is durable history, but must not resurrect a failed collaboration create.
	if c.sm != nil && c.sm.isRetiredCollaborationSession(id, adapter.AgentCodex, "") {
		return false
	}
	c.admissionMu.Lock()
	defer c.admissionMu.Unlock()
	if class := c.admissionByID[id]; class != codexAdmissionUnknown {
		return class == codexAdmissionUserThread
	}
	if until := c.admissionIgnored[id]; time.Now().Before(until) {
		return false
	}
	class := c.classifyAdmission(id)
	if class == codexAdmissionUnknown {
		// The rollback switch permits unverified threads. Do not cache this
		// decision: the rollout can still establish that it belongs to a child.
		return c.admissionDisabled
	}
	if c.admissionByID == nil {
		c.admissionByID = make(map[string]codexAdmissionClass)
	}
	c.admissionByID[id] = class
	if class == codexAdmissionSubagent {
		c.dropAdmissionLocked(id, "subagent")
		return false
	}
	slog.Debug("Codex persistent user thread admitted", "thread", id)
	return true
}

func (c *codexCoordinator) admissionGenerationCurrent(generation uint64) bool {
	c.admissionMu.Lock()
	defer c.admissionMu.Unlock()
	return generation >= c.admissionGeneration
}

// Only the event pump calls these queue operations. admissionMu also protects
// the defensive checks used by concurrent hydration/publication paths.
func (c *codexCoordinator) handleAdmissionMessage(ctx context.Context, message codexapp.Inbound, p *codexProjection, interactions *codexInteractions, now time.Time) {
	if ctx.Err() != nil {
		return
	}
	id, ephemeral := codexAdmissionIdentity(message)
	if c.transferAdmissionBlocked(id) {
		c.rejectUnverifiedRequest(message, interactions)
		return
	}
	if value, binding := c.adopting.Load(id); binding {
		// Native may replay approval/question requests before returning resume.
		// Retain them for verified binding. An unsuccessful candidate must never
		// answer a request belonging to the original client.
		if message.ID != nil {
			if pending, ok := value.(*codexAdoptionFence); ok && pending.hold(message, interactions) {
				return
			}
			if _, stillBlocked := c.adopting.Load(id); !stillBlocked && interactions != nil {
				interactions.Handle(message)
			}
		}
		return
	}
	c.admissionMu.Lock()
	if p.generation < c.admissionGeneration {
		c.admissionMu.Unlock()
		return
	}
	if p.generation > c.admissionGeneration {
		if len(c.admissionPending) > 0 {
			slog.Warn("Codex admission pending reset; persistent threads require hydration", "count", len(c.admissionPending))
		}
		c.admissionGeneration = p.generation
		c.admissionPending = make(map[string]*codexAdmissionPending)
		c.admissionBytes = 0
		c.admissionByID = make(map[string]codexAdmissionClass)
	}
	if c.admissionPending == nil {
		c.admissionPending = make(map[string]*codexAdmissionPending)
	}
	if c.admissionIgnored == nil {
		c.admissionIgnored = make(map[string]time.Time)
	}
	for key, until := range c.admissionIgnored {
		if !now.Before(until) {
			delete(c.admissionIgnored, key)
		}
	}
	if ephemeral && c.admissionByID[id] == codexAdmissionUnknown && c.classifyAdmission(id) != codexAdmissionUserThread {
		if len(c.admissionIgnored) >= codexAdmissionMaxThreads {
			for key := range c.admissionIgnored {
				delete(c.admissionIgnored, key)
				break
			}
		}
		c.admissionIgnored[id] = now.Add(codexAdmissionTTL)
		c.dropAdmissionLocked(id, "explicit_ephemeral")
	}
	ignored := now.Before(c.admissionIgnored[id])
	known := c.admissionByID[id] == codexAdmissionUserThread
	q := c.admissionPending[id]
	probe := q == nil || now.Sub(q.checked) >= time.Second || message.ID != nil
	if q != nil && probe {
		q.checked = now
	}
	c.admissionMu.Unlock()
	if ignored {
		c.rejectUnverifiedRequest(message, interactions)
		return
	}
	if id == "" || known || (probe && c.admissionAllowed(id)) {
		c.flushAdmission(ctx, id, p, interactions)
		c.dispatchAdmitted(ctx, message, p, interactions, now)
		if id != "" && !known {
			c.subscribeAdmitted(ctx, id, p)
		}
		return
	}
	if message.ID != nil {
		// Do not silently hang an approval/question or approve it on behalf of
		// an unverified identity. The native client receives an explicit error.
		c.rejectUnverifiedRequest(message, interactions)
		return
	}
	c.admissionMu.Lock()
	defer c.admissionMu.Unlock()
	if c.admissionByID[id] == codexAdmissionSubagent {
		return
	}
	if q == nil {
		if len(c.admissionPending) >= codexAdmissionMaxThreads {
			var oldest string
			for key, v := range c.admissionPending {
				if oldest == "" || v.created.Before(c.admissionPending[oldest].created) {
					oldest = key
				}
			}
			c.dropAdmissionLocked(oldest, "capacity")
		}
		q = &codexAdmissionPending{created: now, checked: now}
		c.admissionPending[id] = q
	}
	size := len(message.Params) + len(message.Method) + 64
	if size > codexAdmissionMaxBytes || q.bytes+size > codexAdmissionMaxBytes || c.admissionBytes+size > codexAdmissionTotalBytes {
		c.dropAdmissionLocked(id, "buffer_limit_requires_hydration")
		return
	}
	q.frames = append(q.frames, codexAdmissionFrame{message: message, received: now})
	q.bytes += size
	c.admissionBytes += size
}

func (c *codexCoordinator) dropAdmissionLocked(id, reason string) {
	if q := c.admissionPending[id]; q != nil {
		c.admissionBytes -= q.bytes
		delete(c.admissionPending, id)
		slog.Warn("Codex admission candidate released", "thread", id, "reason", reason, "frames", len(q.frames))
	}
}

func (c *codexCoordinator) flushAdmission(ctx context.Context, id string, p *codexProjection, interactions *codexInteractions) {
	c.admissionMu.Lock()
	q := c.admissionPending[id]
	if q != nil {
		c.admissionBytes -= q.bytes
		delete(c.admissionPending, id)
	}
	c.admissionMu.Unlock()
	if q != nil {
		for _, f := range q.frames {
			c.dispatchAdmitted(ctx, f.message, p, interactions, f.received)
		}
	}
}

func (c *codexCoordinator) retryAdmissions(ctx context.Context, p *codexProjection, interactions *codexInteractions, now time.Time) {
	if ctx.Err() != nil || !c.admissionGenerationCurrent(p.generation) {
		return
	}
	c.admissionMu.Lock()
	var ids []string
	for id, q := range c.admissionPending {
		if now.Sub(q.created) >= codexAdmissionTTL {
			c.dropAdmissionLocked(id, "expired_requires_hydration")
			continue
		}
		if len(ids) < 16 && now.Sub(q.checked) >= time.Second {
			ids = append(ids, id)
			q.checked = now
		}
	}
	c.admissionMu.Unlock()
	for _, id := range ids {
		if c.admissionAllowed(id) {
			c.flushAdmission(ctx, id, p, interactions)
			c.subscribeAdmitted(ctx, id, p)
		}
	}
}

func (c *codexCoordinator) dispatchAdmitted(ctx context.Context, message codexapp.Inbound, p *codexProjection, interactions *codexInteractions, received time.Time) {
	if ctx.Err() != nil || !c.admissionGenerationCurrent(p.generation) {
		return
	}
	if id, _ := codexAdmissionIdentity(message); id != "" {
		if c.transferAdmissionBlocked(id) || c.peerOwnsTerminalThread(id) {
			c.rejectUnverifiedRequest(message, interactions)
			return
		}
	}
	if interactions != nil {
		interactions.Handle(message)
	}
	c.projectLiveAt(p, message, received)
	// A failed resume must remain retryable on subsequent status notifications.
	c.maybeSubscribeTerminalThread(ctx, message, p)
}

func (c *codexCoordinator) subscribeAdmitted(ctx context.Context, id string, p *codexProjection) {
	params, _ := json.Marshal(map[string]string{"threadId": id})
	c.maybeSubscribeTerminalThread(ctx, codexapp.Inbound{Method: "thread/status/changed", Params: params}, p)
}

func (c *codexCoordinator) rejectUnverifiedRequest(message codexapp.Inbound, interactions *codexInteractions) {
	if message.ID == nil || interactions == nil || interactions.client == nil {
		return
	}
	if err := interactions.client.Respond(*message.ID, nil, &codexapp.RPCError{Code: -32800, Message: "PocketCtl cannot verify this thread as a persistent user session; retry after persistence"}); err != nil {
		slog.Warn("Codex admission request rejection failed", "method", message.Method, "error", err)
	}
}

// A fork is a top-level session. Never reuse the parent/root fields that
// drive subagent admission, control, or event routing.
func (sm *SessionManager) RememberCodexFork(home, id, origin string) {
	if id != "" && origin != "" && len(origin) <= 64 && id != origin {
		sm.codexForks.LoadOrStore([2]string{home, id}, origin)
	}
}

func (sm *SessionManager) CodexForkOrigin(agent, home, id string) string {
	if agent != adapter.AgentCodex {
		return ""
	}
	value, _ := sm.codexForks.Load([2]string{home, id})
	origin, _ := value.(string)
	return origin
}
