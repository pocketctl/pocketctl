package session

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Only background sync polls share these results. In particular the
// authoritative read after an interaction reply always goes to the server.
type opencodeStatusPolls struct {
	mu      sync.Mutex
	byScope map[opencodePollScope]*opencodeStatusRead
	sweepAt time.Time
}

type opencodePollScope struct {
	server    *adapter.OpencodeServer
	directory string
}

type opencodeStatusRead struct {
	done          chan struct{}
	expires       time.Time
	statuses      map[string]adapter.OpencodeSessionStatus
	err           error
	ownerCanceled bool
}

func (c *opencodeCoordinator) resetPollsOnReconnect() {
	c.statusPolls.reset()
	c.trackMu.Lock()
	c.streamEpoch++
	c.trackMu.Unlock()
}

func (p *opencodeStatusPolls) reset() {
	p.mu.Lock()
	p.byScope = nil
	p.mu.Unlock()
}

func (p *opencodeStatusPolls) read(ctx context.Context, scope opencodePollScope, id string) (*adapter.OpencodeSessionStatus, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		p.mu.Lock()
		now := time.Now()
		if p.byScope == nil {
			p.byScope = make(map[opencodePollScope]*opencodeStatusRead)
		}
		if !now.Before(p.sweepAt) {
			for key, r := range p.byScope {
				if !r.expires.IsZero() && !now.Before(r.expires) {
					delete(p.byScope, key)
				}
			}
			p.sweepAt = now.Add(opencodeSyncInterval)
		}
		r := p.byScope[scope]
		if r == nil || (!r.expires.IsZero() && !now.Before(r.expires)) {
			r = &opencodeStatusRead{done: make(chan struct{})}
			p.byScope[scope] = r
			p.mu.Unlock()
			r.statuses, r.err = scope.server.ListSessionStatuses(ctx, scope.directory)
			r.ownerCanceled = r.err != nil && ctx.Err() != nil
			p.mu.Lock()
			// Never retain failures or extend a slow response's lifetime.
			r.expires = now.Add(opencodeSyncInterval / 2)
			if r.err != nil && p.byScope[scope] == r {
				delete(p.byScope, scope)
			}
			close(r.done)
			p.mu.Unlock()
		} else {
			p.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-r.done:
			}
			// If the original owner was untracked, a live waiter can take over.
			if r.ownerCanceled {
				continue
			}
		}
		if status, ok := r.statuses[id]; ok {
			return &status, nil
		}
		return nil, r.err
	}
}

// The existing differ lives across idle intervals, stream reconnects and
// server replacement. A full read still visits old message parts and Todos.
type opencodePoll struct {
	diff                                  *adapter.OpencodeSync
	documents                             map[string]string
	lastTitle, lastTodos, lastTodoEventID string
	scope                                 opencodePollScope
	lastActivity                          time.Time
	nativeUpdated                         int64
	streamEpoch                           uint64
	nativeIdle                            bool
	delay, skip, tick, titleAt            int
}

func newOpencodePoll(sessionID string, emitUser bool) *opencodePoll {
	return &opencodePoll{diff: adapter.NewOpencodeSync(sessionID, emitUser), documents: make(map[string]string), titleAt: 3}
}

// Do not project an in-flight response after its runtime or directory changed.
func (c *opencodeCoordinator) pollCurrent(ctx context.Context, id string, scope opencodePollScope) bool {
	if ctx.Err() != nil || scope.server != c.srv() {
		return false
	}
	cwd, ok := c.sm.GetSessionCwd(id)
	return ok && cwd == scope.directory
}

func (c *opencodeCoordinator) pollSession(ctx context.Context, id string, p *opencodePoll) {
	p.tick++
	s := c.srv()
	if s == nil {
		p.delay, p.skip = 0, 0
		return
	}
	cwd, _ := c.sm.GetSessionCwd(id)
	scope := opencodePollScope{s, cwd}
	c.trackMu.Lock()
	updated, streamEpoch := c.nativeUpdated[id], c.streamEpoch
	c.trackMu.Unlock()
	native, statusErr := c.statusPolls.read(ctx, scope, id)
	if !c.pollCurrent(ctx, id, scope) {
		return
	}
	activity, _ := c.sm.SessionActivityAt(id)
	idle := native != nil && native.Type == protocol.StatusIdle
	active := statusErr != nil || (native != nil && !idle)
	reset := p.scope != scope || p.streamEpoch != streamEpoch
	wake := reset || activity != p.lastActivity || updated != p.nativeUpdated || p.nativeIdle != idle
	if reset && p.scope.server != nil {
		p.titleAt = p.tick
	}
	p.scope, p.lastActivity, p.nativeUpdated, p.streamEpoch, p.nativeIdle = scope, activity, updated, streamEpoch, idle
	if wake || active {
		p.delay, p.skip = 0, 0
	}
	if p.skip > 0 {
		p.skip--
	} else {
		c.pollSnapshots(ctx, id, p, native, wake || active)
	}
	if p.tick >= p.titleAt && c.pollCurrent(ctx, id, scope) {
		p.titleAt = p.tick + max(3, p.delay)
		if info, err := s.GetSession(ctx, id); err == nil && c.pollCurrent(ctx, id, p.scope) {
			t := strings.TrimSpace(info.Title)
			if t != "" && !strings.HasPrefix(t, "New session") && t != p.lastTitle {
				p.lastTitle = t
				c.sm.UpdateSessionTitle(id, t)
				p.delay, p.skip = 0, 0
			}
		} else {
			p.delay, p.skip = 0, 0
		}
	}
}

func (c *opencodeCoordinator) pollSnapshots(ctx context.Context, id string, p *opencodePoll, native *adapter.OpencodeSessionStatus, changed bool) {
	s, cwd := p.scope.server, p.scope.directory
	msgs, err := s.GetMessages(ctx, id, cwd)
	if !c.pollCurrent(ctx, id, p.scope) {
		return
	}
	if err == nil {
		c.sm.captureOpencodeDocuments(id, msgs, native, p.documents)
		if evs := p.diff.DiffWithNativeStatus(msgs, native); len(evs) > 0 {
			for _, ev := range evs {
				if ev.Type == "session_status" {
					ev.Status = c.sm.applyOpencodeRuntimeStatus(id, ev.Status)
				}
				c.sm.outputCh <- ev
			}
			c.sm.UpdateLastActivity(id)
			changed = true
		}
		// Missing status is not evidence of idle. The original message-based
		// fallback can establish it, but never an empty or running snapshot.
		if (native == nil && len(msgs) == 0) || adapter.OpencodeMessagesRunning(msgs) {
			changed = true
		}
	} else {
		changed = true
	}
	if todos, err := s.ListTodos(ctx, id, cwd); err == nil && c.pollCurrent(ctx, id, p.scope) {
		encoded, _ := json.Marshal(todos)
		key := string(encoded)
		if key != p.lastTodos {
			eventID := adapter.OpencodeTodoEventID(id, todos)
			c.sm.outputCh <- protocol.DaemonEvent{
				Type: "agent_todo", SessionID: id, PartID: "todo:" + id,
				EventID: eventID, PreviousEventID: p.lastTodoEventID,
				Todos: append([]protocol.TodoItem(nil), todos...),
			}
			p.lastTodoEventID = eventID
			c.sm.UpdateLastActivity(id)
			p.lastTodos = key
			changed = true
		}
	} else {
		changed = true
	}
	if changed {
		p.lastActivity, _ = c.sm.SessionActivityAt(id)
		p.delay, p.skip = 0, 0
	} else {
		// Two, four, then at most five one-second ticks between reads.
		p.delay = min(5, max(2, p.delay*2))
		p.skip = p.delay - 1
	}
}
