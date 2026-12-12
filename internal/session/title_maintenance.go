package session

import (
	"context"
	cryptorand "crypto/rand"
	"log/slog"
	"math/rand/v2"
	"sort"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

const (
	titleMaintenanceInterval  = 30 * time.Second
	nativeTitleInitialBackoff = time.Minute
	nativeTitleMaxBackoff     = time.Hour
	nativeTitleRetryBatch     = 32
)

// observeNativeTitle records a source fact without treating its observation as
// delivery. Polling the same index revision must not restart the retry clock.
// The caller holds sm.mu.
func (ps *ProcessState) observeNativeTitle(event *protocol.DaemonEvent) bool {
	previous := ps.NativeTitle
	if previous != nil {
		if previous.TitleSource == "claude-code-manual" && event.TitleSource != "claude-code-manual" {
			return false
		}
		if previous.TitleSource == event.TitleSource {
			if previous.Title == event.Title && previous.TitleUpdatedAt == event.TitleUpdatedAt {
				return true
			}
			if event.TitleSource == "codex" || event.TitleSource == "codex-desktop" {
				oldTime, _ := time.Parse(time.RFC3339Nano, previous.TitleUpdatedAt)
				newTime, _ := time.Parse(time.RFC3339Nano, event.TitleUpdatedAt)
				if newTime.Before(oldTime) {
					return false
				}
				if newTime.Equal(oldTime) && previous.Title == event.Title {
					return true
				}
			}
		}
	}
	ps.NativeTitle = &protocol.DaemonEvent{Type: event.Type, SessionID: event.SessionID,
		Title: event.Title, TitleSource: event.TitleSource, TitleUpdatedAt: event.TitleUpdatedAt}
	ps.TitleUser, ps.TitleAssistant = "", ""
	ps.nativeTitleAttempt, ps.nativeTitleDenials = "", 0
	ps.nativeTitleNextAttempt, ps.nativeTitleBackoff = time.Time{}, 0
	return true
}

func (sm *SessionManager) ObserveNativeTitle(event protocol.DaemonEvent) {
	if event.Type != "session_title_update" || event.Title == "" || event.TitleSource == "" {
		return
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if ps := sm.sessions[event.SessionID]; ps != nil {
		ps.observeNativeTitle(&event)
	}
}

// PrepareNativeTitle runs once before the websocket assigns a sequence number.
// The spool owns retries of a prepared event. Since a transport ACK does not
// confirm that the title was applied, maintenance also reconciles periodically.
func (sm *SessionManager) PrepareNativeTitle(event *protocol.DaemonEvent, now time.Time) bool {
	if event.Type != "session_title_update" || event.TitleSource == "" || event.Title == "" {
		return true
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps := sm.sessions[event.SessionID]
	if ps == nil {
		return !event.NativeTitleRecheck
	}
	if event.NativeTitleRecheck {
		if !ps.nativeTitleQueued || ps.NativeTitle == nil {
			return false
		}
		ps.nativeTitleQueued = false
		if now.Before(ps.nativeTitleNextAttempt) {
			return false
		}
		// An old queued retry must never restore a superseded Claude custom name.
		*event = *ps.NativeTitle
	} else if !ps.observeNativeTitle(event) || !ps.nativeTitleNextAttempt.IsZero() {
		return false
	}
	// Transport persistence and application-level acceptance are independent.
	// Correlate only a denial of this precise attempt on this session.
	ps.nativeTitleAttempt = cryptorand.Text()
	event.NativeTitleAttempt = ps.nativeTitleAttempt
	if ps.nativeTitleBackoff == 0 {
		ps.nativeTitleBackoff = nativeTitleInitialBackoff
	} else {
		ps.nativeTitleBackoff = min(2*ps.nativeTitleBackoff, nativeTitleMaxBackoff)
	}
	// Spread retries over the last half of the interval, including at the cap.
	half := ps.nativeTitleBackoff / 2
	ps.nativeTitleNextAttempt = now.Add(half + rand.N(half))
	return true
}

// DeferNativeTitle is an opaque negative acknowledgement. Old Relays send
// none and keep the usual reconciliation schedule. Allow two early retries
// for an announcement still in flight. After repeated denials, wait for a
// revision or announcement, with one bounded fallback if it was missed.
func (sm *SessionManager) DeferNativeTitle(id, attempt string, now time.Time) {
	if attempt == "" {
		return
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps := sm.sessions[id]
	if ps == nil || ps.NativeTitle == nil || ps.nativeTitleAttempt != attempt {
		return
	}
	ps.nativeTitleAttempt = ""
	ps.nativeTitleDenials = min(3, ps.nativeTitleDenials+1)
	if ps.nativeTitleDenials == 3 {
		ps.nativeTitleNextAttempt = now.Add(12*time.Hour + rand.N(12*time.Hour))
	}
}

// A discovery/create can establish the Relay row after the first title was
// attempted. Run a fresh check even if that attempt is deep into its backoff.
func (sm *SessionManager) RecheckNativeTitleAfterAnnouncement(event *protocol.DaemonEvent, now time.Time) {
	if event.Type != "session_discovered" && event.Type != "session_created" {
		return
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps := sm.sessions[event.SessionID]
	if ps == nil || ps.NativeTitle == nil || ps.nativeTitleNextAttempt.IsZero() {
		return
	}
	ps.nativeTitleAttempt, ps.nativeTitleDenials = "", 0
	if event.Resync {
		now = now.Add(rand.N(3 * titleMaintenanceInterval))
	}
	if now.Before(ps.nativeTitleNextAttempt) {
		ps.nativeTitleNextAttempt = now
		ps.nativeTitleBackoff = nativeTitleInitialBackoff
	}
}

// The daemon-owned loop retries even when no new message arrives. Relay's
// conditional update avoids another provider call after a title is present.
func (sm *SessionManager) RunTitleMaintenance(ctx context.Context) {
	index := watcher.NewCodexTitleIndex()
	ticker := time.NewTicker(titleMaintenanceInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			sm.syncNativeCodexTitles(index)
			for _, event := range sm.pendingTitleEvents(now) {
				select {
				case sm.outputCh <- event:
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

// syncNativeCodexTitles applies the freshest session_index.jsonl name to every
// Codex session. Desktop observers are included so a paused tail loop still
// converges on renames; relay updates stay idempotent.
func (sm *SessionManager) syncNativeCodexTitles(index *watcher.CodexTitleIndex) {
	for _, s := range sm.ListSessions() {
		source := nativeCodexTitleSource(s.Agent)
		if source == "" {
			continue
		}
		if title, ok := index.Lookup(s.SessionID); ok {
			sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: s.SessionID, Title: title.Name, TitleSource: source, TitleUpdatedAt: title.UpdatedAt.UTC().Format(time.RFC3339Nano)})
		}
	}
}

func nativeCodexTitleSource(agent string) string {
	switch agent {
	case adapter.AgentCodex:
		return "codex"
	case adapter.AgentCodexDesktop:
		return "codex-desktop"
	}
	return ""
}

func (sm *SessionManager) pendingTitleEvents(now time.Time) []protocol.DaemonEvent {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	var events []protocol.DaemonEvent
	var retries []*ProcessState
	available := nativeTitleRetryBatch
	enqueue := func(ps *ProcessState) {
		ev := *ps.NativeTitle
		ev.NativeTitleRecheck = true
		ps.nativeTitleQueued = true
		events = append(events, ev)
	}
	for id, ps := range sm.sessions {
		if ps.NativeTitle != nil {
			switch {
			case ps.nativeTitleQueued:
				available--
			case ps.nativeTitleNextAttempt.IsZero():
				enqueue(ps) // a new revision, outside the retry budget
			case !now.Before(ps.nativeTitleNextAttempt):
				retries = append(retries, ps)
			}
			continue
		}
		if ps.TitleUser == "" || ps.TitleAttempts >= MaxTitleAttempts || now.Before(ps.TitleNextAttempt) {
			continue
		}
		ps.TitleAttempts++
		ps.TitleNextAttempt = now.Add(time.Minute << (ps.TitleAttempts - 1))
		events = append(events, protocol.DaemonEvent{Type: "generate_title_request", SessionID: id, UserMessage: ps.TitleUser, AssistantMessage: ps.TitleAssistant})
		slog.Info("session title generation requested", "session", id, "attempt", ps.TitleAttempts)
	}
	// Prioritize the longest overdue, including when hundreds of sessions
	// are announced together. Bound both each tick and disconnected backlog.
	sort.Slice(retries, func(i, j int) bool {
		return retries[i].nativeTitleNextAttempt.Before(retries[j].nativeTitleNextAttempt)
	})
	for _, ps := range retries[:min(max(available, 0), len(retries))] {
		enqueue(ps)
	}
	return events
}
