package session

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

func TestGenerateTitleAttemptCap(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	sm.sessions["sid"] = &ProcessState{SessionID: "sid"}
	sm.GenerateTitle("sid", "u", "a")
	if events := sm.pendingTitleEvents(time.Now()); len(events) != 0 {
		t.Fatal("native title grace period must delay fallback")
	}
	for i := 0; i < MaxTitleAttempts; i++ {
		now := sm.sessions["sid"].TitleNextAttempt
		events := sm.pendingTitleEvents(now)
		if len(events) != 1 || events[0].Type != "generate_title_request" || events[0].UserMessage != "u" || events[0].AssistantMessage != "a" {
			t.Fatalf("attempt %d: %+v", i, events)
		}
		if events := sm.pendingTitleEvents(now); len(events) != 0 {
			t.Fatal("retry must respect backoff")
		}
		if got := sm.sessions["sid"].TitleNextAttempt.Sub(now); got != time.Minute<<i {
			t.Fatalf("backoff = %v", got)
		}
	}
	sm.GenerateTitle("sid", "new user", "new answer")
	if events := sm.pendingTitleEvents(time.Now().Add(24 * time.Hour)); len(events) != 0 {
		t.Fatal("new messages must not bypass retry cap")
	}
}

func TestGenerateTitleUnknownOrMissingContent(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	sm.sessions["sid"] = &ProcessState{SessionID: "sid"}
	sm.GenerateTitle("unknown", "u", "a")
	sm.GenerateTitle("sid", "u", "")
	if events := sm.pendingTitleEvents(time.Now().Add(time.Hour)); len(events) != 0 {
		t.Fatalf("invalid request emitted: %+v", events)
	}
}

func TestNativeTitleCancelsFallbackAndProtectsCustomName(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	sm.sessions["sid"] = &ProcessState{SessionID: "sid"}
	sm.GenerateTitle("sid", "u", "a")
	sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: "custom", TitleSource: "claude-code-manual", Seq: 9, EventID: "old"})
	sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: "ai", TitleSource: "claude-code"})
	events := sm.pendingTitleEvents(time.Now().Add(time.Hour))
	if len(events) != 1 || events[0].Title != "custom" || events[0].Seq != 0 || events[0].EventID != "" || sm.sessions["sid"].TitleUser != "" {
		t.Fatalf("native priority/retry envelope: %+v", events)
	}
}

func TestCodexNativeTitleIgnoresStaleIndex(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	sm.sessions["sid"] = &ProcessState{SessionID: "sid"}
	for i, stamp := range []string{"2026-09-08T10:00:00Z", "2026-09-08T09:00:00Z"} {
		sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: []string{"new", "old"}[i], TitleSource: "codex", TitleUpdatedAt: stamp})
	}
	if got := sm.sessions["sid"].NativeTitle.Title; got != "new" {
		t.Fatalf("stale index replaced name: %s", got)
	}
}

func TestCodexDesktopNativeTitleIgnoresStaleIndex(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	sm.sessions["desk"] = &ProcessState{SessionID: "desk"}
	for i, stamp := range []string{"2026-10-01T10:00:00Z", "2026-10-01T09:00:00Z"} {
		sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: "desk", Title: []string{"new", "old"}[i], TitleSource: "codex-desktop", TitleUpdatedAt: stamp})
	}
	if got := sm.sessions["desk"].NativeTitle.Title; got != "new" {
		t.Fatalf("stale desktop index replaced name: %s", got)
	}
}

// Desktop observers rely on the tail loop for names; the maintenance pass must
// still cover them so a paused tail converges on renames within a tick.
func TestTitleMaintenanceSyncsCodexDesktopObserver(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", dir)
	if err := os.WriteFile(filepath.Join(dir, "session_index.jsonl"), []byte(
		`{"id":"desk","thread_name":"桌面标题","updated_at":"2026-10-01T10:00:00Z"}`+"\n"+
			`{"id":"cli","thread_name":"命令行标题","updated_at":"2026-10-01T10:00:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	sm.sessions["cli"] = &ProcessState{SessionID: "cli", Agent: "codex"}
	sm.sessions["desk"] = &ProcessState{SessionID: "desk", Agent: "codex-desktop", Source: "observer"}
	sm.sessions["cc"] = &ProcessState{SessionID: "cc", Agent: "claude-code"}
	sm.syncNativeCodexTitles(watcher.NewCodexTitleIndex())
	if ps := sm.sessions["cc"]; ps.NativeTitle != nil {
		t.Fatalf("claude session must not consume codex names: %+v", ps.NativeTitle)
	}
	bySource := map[string]protocol.DaemonEvent{}
	for _, ev := range sm.pendingTitleEvents(time.Now()) {
		if ev.Type != "session_title_update" {
			continue
		}
		bySource[ev.TitleSource] = ev
	}
	if ev := bySource["codex"]; ev.Title != "命令行标题" || ev.SessionID != "cli" {
		t.Fatalf("codex native title missing: %+v", ev)
	}
	ev, ok := bySource["codex-desktop"]
	if !ok || ev.Title != "桌面标题" || ev.SessionID != "desk" || ev.TitleUpdatedAt != "2026-10-01T10:00:00Z" {
		t.Fatalf("desktop observer title missing: ok=%v %+v", ok, ev)
	}
}

func TestNativeTitleStableTrafficAndReconciliation(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	start := time.Unix(1_800_000_000, 0)
	ps := &ProcessState{SessionID: "desktop", Agent: "codex-desktop"}
	sm.sessions[ps.SessionID] = ps
	event := protocol.DaemonEvent{Type: "session_title_update", SessionID: ps.SessionID,
		Title: "name", TitleSource: "codex-desktop", TitleUpdatedAt: start.UTC().Format(time.RFC3339Nano)}
	if !sm.PrepareNativeTitle(&event, start) {
		t.Fatal("first observation was lost")
	}
	total, firstHour := 1, 1
	for elapsed := titleMaintenanceInterval; elapsed <= 24*time.Hour; elapsed += titleMaintenanceInterval {
		now := start.Add(elapsed)
		// Represent both observers seeing the same revision even if the first
		// attempt found no row. The Relay sends no applied-title confirmation.
		sm.ObserveNativeTitle(event)
		if sm.PrepareNativeTitle(&event, now) {
			t.Fatal("a duplicate bypassed scheduled maintenance")
		}
		for _, retry := range sm.pendingTitleEvents(now) {
			if !sm.PrepareNativeTitle(&retry, now) || retry.Title != event.Title || retry.NativeTitleRecheck {
				t.Fatalf("lost reconciliation at %s: %+v", elapsed, retry)
			}
			total++
			if elapsed <= time.Hour {
				firstHour++
			}
			delay := ps.nativeTitleNextAttempt.Sub(now)
			if delay < ps.nativeTitleBackoff/2 || delay > nativeTitleMaxBackoff {
				t.Fatalf("retry outside bounded jitter: %s", delay)
			}
		}
		if now.Sub(ps.nativeTitleNextAttempt) > titleMaintenanceInterval {
			t.Fatalf("stable revision stopped reconciling at %s", elapsed)
		}
	}
	if firstHour < 6 || firstHour > 7 || total < 28 || total > 54 {
		t.Fatalf("unexpected attempt count first hour=%d, day=%d", firstHour, total)
	}
	t.Logf("one stable desktop session, one simulated day: first hour=%d, 24 hours=%d", firstHour, total)
}

func TestNativeTitleChangesAndQueuedRetry(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	now := time.Unix(1_800_000_000, 0)
	ps := &ProcessState{SessionID: "sid", Agent: "codex"}
	sm.sessions["sid"] = ps
	event := protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid",
		Title: "first", TitleSource: "codex", TitleUpdatedAt: "2026-10-01T10:00:00Z", EventID: "original", Seq: 19}
	if !sm.PrepareNativeTitle(&event, now) || event.EventID != "original" || event.Seq != 19 {
		t.Fatal("live observation lost its envelope")
	}
	due := ps.nativeTitleNextAttempt
	retry := sm.pendingTitleEvents(due)[0]
	if got := sm.pendingTitleEvents(due.Add(time.Hour)); len(got) != 0 {
		t.Fatal("a blocked queue accumulated duplicate retries")
	}
	event.TitleUpdatedAt = "2026-10-01T12:00:00+02:00"
	if sm.PrepareNativeTitle(&event, due) {
		t.Fatal("alternate encoding of the same instant was resent")
	}
	event.Title = "correction"
	if !sm.PrepareNativeTitle(&event, due) {
		t.Fatal("timestamp tie suppressed a real rename")
	}
	if sm.PrepareNativeTitle(&retry, due) {
		t.Fatal("old retry overwrote the correction")
	}
	event.TitleUpdatedAt = "2026-10-01T09:59:59Z"
	if sm.PrepareNativeTitle(&event, due) {
		t.Fatal("stale source event was forwarded")
	}
	event.TitleUpdatedAt = "2026-10-01T10:01:00Z"
	if !sm.PrepareNativeTitle(&event, due) {
		t.Fatal("new revision with identical text lost its timestamp")
	}
	event = protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: "custom", TitleSource: "claude-code-manual"}
	if !sm.PrepareNativeTitle(&event, due) {
		t.Fatal("custom title was lost")
	}
	event.Title, event.TitleSource = "auto", "claude-code"
	if sm.PrepareNativeTitle(&event, due) {
		t.Fatal("automatic title bypassed manual priority")
	}
	due = ps.nativeTitleNextAttempt
	retry = sm.pendingTitleEvents(due)[0]
	if !sm.PrepareNativeTitle(&retry, due) || retry.Title != "custom" || retry.EventID != "" || retry.Seq != 0 {
		t.Fatal("retry did not use a fresh envelope for the current title")
	}
}

func TestNativeTitleRetryAfterAnnouncement(t *testing.T) {
	for _, tc := range []struct {
		typ    string
		resync bool
	}{
		{"session_created", false}, {"session_discovered", false}, {"session_discovered", true},
	} {
		t.Run(fmt.Sprintf("%s/resync=%t", tc.typ, tc.resync), func(t *testing.T) {
			sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
			now := time.Unix(1_800_000_000, 0)
			ps := &ProcessState{SessionID: "sid"}
			sm.sessions["sid"] = ps
			title := protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: "custom", TitleSource: "claude-code-manual"}
			if !sm.PrepareNativeTitle(&title, now) {
				t.Fatal("first title was lost")
			}
			// Relay acknowledged the envelope while the row did not yet exist.
			ps.nativeTitleBackoff = nativeTitleMaxBackoff
			ps.nativeTitleNextAttempt = now.Add(time.Hour)
			announcement := protocol.DaemonEvent{Type: tc.typ, SessionID: "sid", Resync: tc.resync}
			sm.RecheckNativeTitleAfterAnnouncement(&announcement, now)
			deadline := now
			if tc.resync {
				deadline = now.Add(3 * titleMaintenanceInterval)
			}
			got := sm.pendingTitleEvents(deadline)
			if len(got) != 1 || !sm.PrepareNativeTitle(&got[0], deadline) || got[0].Title != "custom" {
				t.Fatal("title did not reconcile after the row became available")
			}
			if got := sm.pendingTitleEvents(deadline); len(got) != 0 {
				t.Fatal("announcement caused repeated immediate sends")
			}
		})
	}
}

func TestNativeTitleBatchBudgetAndDisconnectedQueue(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	start := time.Unix(1_800_000_000, 0)
	const population = nativeTitleRetryBatch * 3
	for i := 0; i < population; i++ {
		id := fmt.Sprint(i)
		ps := &ProcessState{SessionID: id}
		sm.sessions[id] = ps
		event := protocol.DaemonEvent{Type: "session_title_update", SessionID: id, Title: "old", TitleSource: "claude-code-manual"}
		sm.PrepareNativeTitle(&event, start)
		ps.nativeTitleBackoff = nativeTitleMaxBackoff
		ps.nativeTitleNextAttempt = start.Add(time.Hour)
	}
	// All sessions were reannounced after a reconnect.
	for id := range sm.sessions {
		evt := protocol.DaemonEvent{Type: "session_discovered", SessionID: id, Resync: true}
		sm.RecheckNativeTitleAfterAnnouncement(&evt, start)
	}
	now := start.Add(3 * titleMaintenanceInterval)
	first := sm.pendingTitleEvents(now)
	if len(first) != nativeTitleRetryBatch {
		t.Fatalf("first retry window=%d", len(first))
	}
	if extra := sm.pendingTitleEvents(now.Add(time.Hour)); len(extra) != 0 {
		t.Fatal("disconnected backlog exceeded budget")
	}
	latest := first[0]
	latest.NativeTitleRecheck = false
	latest.Title = "renamed while disconnected"
	sm.ObserveNativeTitle(latest)
	seen := map[string]bool{}
	for tick := 0; tick < 3; tick++ {
		events := first
		if tick > 0 {
			events = sm.pendingTitleEvents(now)
		}
		if len(events) != nativeTitleRetryBatch {
			t.Fatalf("tick %d retries=%d", tick, len(events))
		}
		for _, event := range events {
			if !sm.PrepareNativeTitle(&event, now) || seen[event.SessionID] {
				t.Fatalf("missing or repeated reconciliation: %s", event.SessionID)
			}
			if event.SessionID == latest.SessionID && event.Title != latest.Title {
				t.Fatal("queued retry restored pre-disconnect title")
			}
			seen[event.SessionID] = true
		}
		now = now.Add(titleMaintenanceInterval)
	}
	if len(seen) != population {
		t.Fatalf("reconciled %d/%d", len(seen), population)
	}
}

func TestNativeTitleRetryFollowsRemapAndRetirement(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	now := time.Unix(1_800_000_000, 0)
	sm.sessions["temp"] = &ProcessState{SessionID: "temp"}
	sm.ObserveNativeTitle(protocol.DaemonEvent{Type: "session_title_update", SessionID: "temp", Title: "name", TitleSource: "claude-code"})
	old := sm.pendingTitleEvents(now)[0]
	if _, _, ok := sm.remapSessionID("temp", "real"); !ok {
		t.Fatal("session was not remapped")
	}
	if sm.PrepareNativeTitle(&old, now) {
		t.Fatal("retry for old id was sent")
	}
	got := sm.pendingTitleEvents(now)
	if len(got) != 1 || got[0].SessionID != "real" || !sm.PrepareNativeTitle(&got[0], now) {
		t.Fatal("remapped title was lost")
	}
	retry := sm.pendingTitleEvents(now.Add(time.Hour))[0]
	delete(sm.sessions, "real")
	if sm.PrepareNativeTitle(&retry, now.Add(time.Hour)) {
		t.Fatal("retry sent after local session retirement")
	}
}

func TestNativeTitleDenialsAreBoundToAttemptAndResetOnAnnouncement(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	ps := &ProcessState{SessionID: "sid", Agent: "codex"}
	sm.sessions["sid"] = ps
	now := time.Unix(1800000000, 0)
	event := protocol.DaemonEvent{Type: "session_title_update", SessionID: "sid", Title: "label", TitleSource: "codex", TitleUpdatedAt: now.UTC().Format(time.RFC3339)}
	if !sm.PrepareNativeTitle(&event, now) {
		t.Fatal("first revision lost")
	}
	last := ""
	for i := 0; i < 3; i++ {
		if event.NativeTitleAttempt == "" || event.NativeTitleAttempt == last {
			t.Fatal("attempt lacks unique correlation")
		}
		last = event.NativeTitleAttempt
		sm.DeferNativeTitle("sid", last, now)
		sm.DeferNativeTitle("sid", last, now)
		if i == 2 {
			break
		}
		now = now.Add(3 * time.Minute)
		next := sm.pendingTitleEvents(now)
		if len(next) != 1 || !sm.PrepareNativeTitle(&next[0], now) {
			t.Fatal("transient registration grace lost")
		}
		event = next[0]
	}
	if len(sm.pendingTitleEvents(now.Add(2*time.Hour))) != 0 {
		t.Fatal("continued to retry an unrecognized title")
	}
	sm.RecheckNativeTitleAfterAnnouncement(&protocol.DaemonEvent{Type: "session_created", SessionID: "sid"}, now)
	sm.DeferNativeTitle("sid", last, now)
	retry := sm.pendingTitleEvents(now)
	if len(retry) != 1 || !sm.PrepareNativeTitle(&retry[0], now) {
		t.Fatal("registration failed to resume title reconciliation")
	}
	event.Title = "renamed"
	event.TitleUpdatedAt = now.UTC().Format(time.RFC3339)
	if !sm.PrepareNativeTitle(&event, now) {
		t.Fatal("new revision suppressed")
	}
	sm.DeferNativeTitle("sid", retry[0].NativeTitleAttempt, now)
	if ps.nativeTitleNextAttempt.After(now.Add(time.Minute)) {
		t.Fatal("stale reply postponed a new title")
	}
}
