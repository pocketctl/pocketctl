package ws

import (
	"sync"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Only briefly hold native output between registration of a fresh thread and
// the create result. Other threads and the lifecycle messages stay independent.
type teamAnnouncement struct {
	mu     sync.Mutex
	held   []protocol.DaemonEvent
	closed bool
}

// HoldTeamOutput is installed before the first prompt. Always release it after
// the create result, including rejection. Relay alone decides what is public.
func (c *Client) HoldTeamOutput(id string) func() {
	g := &teamAnnouncement{}
	if _, loaded := c.teamAnnouncements.LoadOrStore(id, g); loaded {
		return func() {}
	}
	return func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.closed {
			return
		}
		// The native reader and this goroutine serialize only for this ID.
		// sendEvent uses the normal durable buffer, including while disconnected.
		for _, event := range g.held {
			c.sendEvent(event)
		}
		g.held = nil
		g.closed = true
		c.teamAnnouncements.Delete(id)
	}
}

func (c *Client) holdTeamOutput(event protocol.DaemonEvent) bool {
	if event.SessionID == "" || event.Collaboration != nil {
		return false
	}
	v, ok := c.teamAnnouncements.Load(event.SessionID)
	if !ok {
		return false
	}
	g := v.(*teamAnnouncement)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false
	}
	g.held = append(g.held, event)
	return true
}
