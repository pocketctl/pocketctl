package ws

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

const sessionSyncCapability = "session_sync_v1"

// Decisions precede metadata, content enrichment, document capture and spool
// admission. Permanent exclusions and acknowledged Team pauses survive a restart.
type sessionSync struct {
	mu        sync.Mutex
	dir       string
	ready     chan struct{}
	enabled   bool
	unmetered bool
	decisions map[string]string
	roots     map[string]string
	replies   map[string]chan syncReply
	local     func(string) bool
	detach    func(string) bool
}

type syncReply struct {
	Request  string `json:"request_id"`
	Session  string `json:"session_id"`
	Decision string `json:"decision"`
}

func (c *Client) EnableSessionSync(dir string, local, detach func(string) bool) error {
	path := filepath.Join(dir, "sync-exclusions", fmt.Sprintf("%x", sha256.Sum256([]byte(c.daemonID))))
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	g := &sessionSync{dir: path, ready: make(chan struct{}), local: local, detach: detach,
		decisions: map[string]string{}, roots: map[string]string{}, replies: map[string]chan syncReply{}}
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() && len(entry.Name()) == 69 && entry.Name()[64:] == ".team" && g.decisions[entry.Name()[:64]] != "excluded" {
			g.decisions[entry.Name()[:64]] = "team-paused"
		}
		if !entry.IsDir() && len(entry.Name()) == 64 {
			g.decisions[entry.Name()] = "excluded"
		}
	}
	c.syncGate = g
	return nil
}

func syncKey(id string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(id))) }

// Never reuse an affirmative answer across registrations. Local exclusions
// remain in force even while the host is offline or changes Relay.
func (g *sessionSync) reconnecting() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	select {
	case <-g.ready:
		g.ready = make(chan struct{})
	default:
	}
	g.enabled = false
	g.unmetered = false
	for key, state := range g.decisions {
		if state != "excluded" && state != "team-paused" {
			delete(g.decisions, key)
		}
	}
	for _, ch := range g.replies {
		select {
		case ch <- syncReply{}:
		default:
		}
	}
}

func (g *sessionSync) registered(ack protocol.RegisterAckMessage) {
	if g == nil || ack.Status != "ok" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.enabled = containsCapability(ack.Capabilities, sessionSyncCapability)
	g.unmetered = containsCapability(ack.Capabilities, "session_sync_unmetered")
	select {
	case <-g.ready:
	default:
		close(g.ready)
	}
}

func (g *sessionSync) excluded(id string) bool {
	if g == nil || id == "" {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for depth := 0; id != ""; depth++ {
		if depth >= 32 || g.decisions[syncKey(id)] == "excluded" || g.decisions[syncKey(id)] == "team-paused" {
			return true
		}
		id = g.roots[id]
	}
	return false
}

func (g *sessionSync) exclude(id string) bool {
	key := syncKey(id)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.decisions[key] = "excluded"
	// Filenames are opaque. A marker is valid even after an interrupted write.
	f, err := os.OpenFile(filepath.Join(g.dir, key), os.O_WRONLY|os.O_CREATE, 0600)
	if err != nil {
		return false
	}
	return f.Close() == nil
}

func (g *sessionSync) resolve(data []byte) {
	if g == nil {
		return
	}
	var reply syncReply
	if json.Unmarshal(data, &reply) != nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if ch := g.replies[reply.Request]; ch != nil {
		select {
		case ch <- reply:
		default:
		}
	}
}

func syncActive(status string) bool {
	switch status {
	case "completed", "disconnected", "error", "exited", "killed", "failed", "stopped", "terminated", "abandoned":
		return false
	}
	return true
}

// This request deliberately carries no cwd, title, agent output or prompt.
// readPump resolves replies independently of the session output loop.
func (c *Client) AdmitLocalSession(ctx context.Context, id, status string) bool {
	g := c.syncGate
	if g == nil {
		return true
	}
	if id == "" || g.excluded(id) {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	g.mu.Lock()
	ready := g.ready
	g.mu.Unlock()
	select {
	case <-ready:
	case <-ctx.Done():
		return false
	}
	active := syncActive(status)
	key := syncKey(id)
	g.mu.Lock()
	decision := g.decisions[key]
	if decision == "team-paused" {
		g.mu.Unlock()
		return false
	}
	if ready != g.ready || decision == "excluded" || !g.enabled || decision == "live" || (!active && decision == "history") {
		ok := ready == g.ready && (g.enabled || g.unmetered) && decision != "excluded"
		g.mu.Unlock()
		return ok
	}
	req := uuid.NewString()
	ch := make(chan syncReply, 1)
	g.replies[req] = ch
	g.mu.Unlock()
	defer func() { g.mu.Lock(); delete(g.replies, req); g.mu.Unlock() }()
	data, _ := json.Marshal(map[string]any{"type": "session_sync_admit", "request_id": req, "session_id": id, "active": active})
	if c.writeMessage(ctx, data) != nil {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case r := <-ch:
		if r.Session != id {
			return false
		}
		if r.Decision == "denied" || r.Decision == "stopped" {
			g.exclude(id)
			// A restored local process can predate the first decision after
			// restart. Remove its observer without signalling a native task.
			if g.local(id) {
				g.detach(id)
			}
			return false
		}
		if r.Decision != "allowed" {
			return false
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		if ready != g.ready || g.decisions[key] == "team-paused" || g.decisions[key] == "excluded" {
			return false
		}
		if active {
			g.decisions[key] = "live"
		} else if g.decisions[key] != "live" {
			g.decisions[key] = "history"
		}
		return true
	}
}

// Retire only a confirmed ghost, never an offline or uncertain process.
// A lost notification is safe: the next registration will reconcile it.
func (c *Client) RetireLocalClaim(ctx context.Context, id string) {
	g := c.syncGate
	if g == nil || id == "" {
		return
	}
	key := syncKey(id)
	g.mu.Lock()
	if g.decisions[key] != "live" {
		g.mu.Unlock()
		return
	}
	delete(g.decisions, key)
	g.mu.Unlock()
	data, _ := json.Marshal(map[string]string{"type": "session_sync_retire", "session_id": id, "request_id": uuid.NewString()})
	_ = c.writeMessage(ctx, data)
}

func (c *Client) AdmitObserverSession(ctx context.Context, id, root, status string) bool {
	g := c.syncGate
	if g == nil {
		return true
	}
	if g.excluded(id) {
		return false
	}
	if id != root {
		g.mu.Lock()
		g.roots[id] = root
		g.mu.Unlock()
	}
	return c.AdmitLocalSession(ctx, root, status)
}

func (c *Client) syncEvent(ctx context.Context, e protocol.DaemonEvent) bool {
	g := c.syncGate
	if g == nil {
		return true
	}
	id := e.SessionID
	if id == "" {
		return true
	}
	if g.excluded(id) || g.excluded(e.OldSessionID) || g.excluded(e.RootSessionID) || g.excluded(e.ParentSessionID) {
		if !g.excluded(id) && !g.teamPaused(e.OldSessionID) && !g.teamPaused(e.ParentSessionID) && !g.teamPaused(e.RootSessionID) {
			g.exclude(id)
		}
		return false
	}
	root := e.RootSessionID
	if root == "" {
		root = e.ParentSessionID
	}
	if root == "" {
		g.mu.Lock()
		root = g.roots[id]
		g.mu.Unlock()
	}
	if root != "" && root != id {
		g.mu.Lock()
		if parent := g.roots[root]; parent != "" {
			root = parent
		}
		g.roots[id] = root
		g.mu.Unlock()
		if g.excluded(root) {
			return false
		}
		// A child can neither activate a historical root nor release its slot.
		g.mu.Lock()
		decision := g.decisions[syncKey(root)]
		g.mu.Unlock()
		if decision == "history" || decision == "live" {
			return true
		}
		id = root
	}
	if e.Type == "session_created" || e.Type == "session_create_failed" || e.Collaboration != nil {
		return true
	}
	g.mu.Lock()
	known := g.decisions[syncKey(id)]
	g.mu.Unlock()
	if known == "excluded" {
		return false
	}
	if known == "live" {
		return true
	}
	if known == "history" && e.Type != "session_status" && e.Type != "session_discovered" {
		// Some native runtimes deliver the first prompt before the next
		// lifecycle edge. Do not leak this new turn through a history grant.
		if !e.Resync && (e.Type == "user_text" || e.Type == "agent_text" || e.Type == "tool_call") {
			return c.AdmitLocalSession(ctx, id, "running")
		}
		return true
	}
	if id == e.SessionID && e.Source != "terminal" && e.Source != "observer" && !g.local(id) && known == "" {
		return true
	}
	return c.AdmitLocalSession(ctx, id, e.Status)
}

func (g *sessionSync) completed(e protocol.DaemonEvent) {
	if g == nil || e.Type != "session_status" || syncActive(e.Status) {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	key := syncKey(e.SessionID)
	if g.decisions[key] == "live" {
		g.decisions[key] = "history"
	}
}

func (g *sessionSync) stop(id string) bool {
	if g == nil || id == "" {
		return false
	}
	g.mu.Lock()
	enabled := g.enabled
	g.mu.Unlock()
	if !enabled {
		return false
	}
	if g.teamPaused(id) {
		return false
	}
	if g.excluded(id) {
		return g.exclude(id)
	}
	// Detach observation only. Never signal the process, close a PTY, or abort a turn.
	if !g.detach(id) {
		return false
	}
	return g.exclude(id)
}

// A stop receipt must not pass a frame already committed to the spool.
// The read pump must remain available to process event_ack while waiting.
func (c *Client) waitSyncDrain(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	c.outMu.Lock()
	end := c.seqCtr
	c.outMu.Unlock()
	check := time.NewTicker(25 * time.Millisecond)
	defer check.Stop()
	var nextPing time.Time
	for {
		c.outMu.Lock()
		drained := c.ackedSeq >= end
		c.outMu.Unlock()
		if drained {
			return true
		}
		// Legacy Relay sends its persisted watermark on ping. The ordinary
		// 10-second heartbeat can arrive after the stop request expires.
		// Recheck if persistence was still in flight on the first ping.
		if time.Now().After(nextPing) {
			if c.writeMessage(ctx, []byte(`{"type":"ping"}`)) != nil {
				return false
			}
			nextPing = time.Now().Add(time.Second)
		}
		select {
		case <-ctx.Done():
			return false
		case <-check.C:
		}
	}
}

// File capture never asks Relay for admission by itself.
func (c *Client) SessionFileAllowed(id string, admitted bool) bool {
	g := c.syncGate
	if g == nil || id == "" || g.excluded(id) {
		return false
	}
	local := g.local != nil && g.local(id)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.roots[id] != "" {
		return false
	}
	switch g.decisions[syncKey(id)] {
	case "excluded":
		return false
	case "live":
		return true
	case "history":
		return admitted
	default:
		return !local || g.unmetered
	}
}

// A Team pause is reversible and cannot override a permanent personal stop.
func (g *sessionSync) teamPaused(id string) bool {
	if g == nil || id == "" {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for depth := 0; id != "" && depth < 32; depth++ {
		if g.decisions[syncKey(id)] == "team-paused" {
			return true
		}
		id = g.roots[id]
	}
	return false
}

func (c *Client) PauseTeamSync(ctx context.Context, id string, idle func() bool) (drained, paused bool) {
	g := c.syncGate
	if g == nil || id == "" || (!g.teamPaused(id) && !idle()) {
		return false, g != nil && g.teamPaused(id)
	}
	key := syncKey(id)
	g.mu.Lock()
	if !g.enabled || g.decisions[key] == "excluded" {
		g.mu.Unlock()
		return false, g != nil && g.teamPaused(id)
	}
	if err := os.WriteFile(filepath.Join(g.dir, key+".team"), nil, 0600); err != nil {
		g.mu.Unlock()
		return false, g != nil && g.teamPaused(id)
	}
	g.decisions[key] = "team-paused"
	g.mu.Unlock()
	return c.waitSyncDrain(ctx), true
}

// Called only after a fresh quota grant and collaboration authorization.
func (c *Client) ResumeTeamSync(id string) bool {
	g := c.syncGate
	if g == nil {
		return true
	}
	key := syncKey(id)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.decisions[key] == "excluded" {
		return false
	}
	if g.decisions[key] != "team-paused" {
		return true
	}
	if !g.enabled || os.Remove(filepath.Join(g.dir, key+".team")) != nil {
		return false
	}
	delete(g.decisions, key)
	return true
}
