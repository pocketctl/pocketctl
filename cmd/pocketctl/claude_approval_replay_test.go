package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/repositoryidentity"
	"github.com/pocketctl/pocketctl/internal/session"
)

func TestReconnectReadsEachWorkingDirectoryOncePerConnection(t *testing.T) {
	sessions := make([]session.SessionInfo, 73)
	for i := range sessions {
		cwd := "/work/project"
		if i >= 69 {
			cwd = "/work/plain"
		}
		sessions[i] = session.SessionInfo{SessionID: fmt.Sprintf("test-%d", i), Cwd: cwd}
	}
	sessions[len(sessions)-1].Cwd = ""
	head := "first"
	calls := make(map[string]int)
	resolve := func(_ context.Context, cwd string) (repositoryidentity.Observation, bool) {
		calls[cwd]++
		if cwd == "/work/project" {
			return repositoryidentity.Observation{RepositoryID: "example.test/project", CommitSHA: head}, true
		}
		return repositoryidentity.Observation{CommitSHA: "unverified"}, false
	}
	for cycle := 1; cycle <= 2; cycle++ {
		events, directories := reconnectSessionEvents(context.Background(), sessions, nil, resolve)
		if len(events) != len(sessions) || directories != 2 || len(calls) != 2 ||
			calls["/work/project"] != cycle || calls["/work/plain"] != cycle {
			t.Fatalf("cycle %d: %d snapshots, %d directories, calls %v", cycle, len(events), directories, calls)
		}
		for i, event := range events {
			wantHead := ""
			if sessions[i].Cwd == "/work/project" {
				wantHead = head
			}
			if event.SessionID != sessions[i].SessionID || event.CommitSHA != wantHead || !event.Resync {
				t.Fatalf("cycle %d snapshot %d: session %q head %q resync %t", cycle, i, event.SessionID, event.CommitSHA, event.Resync)
			}
		}
		head = "second"
	}
}

func TestClaudeApprovalReconnectReplayFollowsDiscovery(t *testing.T) {
	sessions := []session.SessionInfo{
		{SessionID: "claude-1", Agent: adapter.AgentClaude, Status: protocol.StatusWaitingApproval},
		{SessionID: "codex-1", Agent: adapter.AgentCodex, Status: protocol.StatusRunning},
		{SessionID: "opencode-1", Agent: adapter.AgentOpencode, Status: protocol.StatusRunning},
	}
	calls := make([]string, 0, len(sessions))
	events, _ := reconnectSessionEvents(context.Background(), sessions, func(sessionID string) []protocol.DaemonEvent {
		calls = append(calls, sessionID)
		if sessionID != "claude-1" {
			return nil
		}
		return []protocol.DaemonEvent{{
			Type: "approval_request", SessionID: sessionID, RequestID: "req-1",
		}}
	}, repositoryidentity.Resolve)

	if len(events) != 4 {
		t.Fatalf("events len=%d want 4", len(events))
	}
	for i, event := range events[:3] {
		if event.Type != "session_discovered" || event.SessionID != sessions[i].SessionID {
			t.Fatalf("discovery[%d]=%#v", i, event)
		}
	}
	if replay := events[3]; replay.Type != "approval_request" || replay.SessionID != "claude-1" || replay.RequestID != "req-1" {
		t.Fatalf("replay=%#v", replay)
	}
	if len(calls) != 3 {
		t.Fatalf("pending callback calls=%v", calls)
	}
}

func TestRecoverClaudeApprovalEventsClosesOrphans(t *testing.T) {
	events := recoverClaudeApprovalEvents(&daemon.ClaudeApprovalState{
		DaemonID: "daemon-1",
		Requests: []daemon.ClaudeApprovalStateItem{
			{SessionID: "claude-1", RequestID: "req-1", CreatedAt: time.Now()},
			{SessionID: "claude-1", RequestID: "req-2", CreatedAt: time.Now()},
		},
	})
	if len(events) != 2 {
		t.Fatalf("events len=%d want 2", len(events))
	}
	for i, event := range events {
		if event.Type != "approval_resolved" || event.Reason != "daemon_restarted" {
			t.Fatalf("event[%d]=%#v", i, event)
		}
		if event.RequestID != "req-"+string(rune('1'+i)) {
			t.Fatalf("event[%d] request=%q", i, event.RequestID)
		}
	}
}

func TestReconnectSessionEventsWithoutClaudeReplayIsUnchanged(t *testing.T) {
	sessions := []session.SessionInfo{
		{SessionID: "codex-1", Agent: adapter.AgentCodex},
		{SessionID: "opencode-1", Agent: adapter.AgentOpencode},
	}
	events, _ := reconnectSessionEvents(context.Background(), sessions, func(string) []protocol.DaemonEvent { return nil }, repositoryidentity.Resolve)
	if len(events) != len(sessions) {
		t.Fatalf("events len=%d want %d", len(events), len(sessions))
	}
	for _, event := range events {
		if event.Type != "session_discovered" {
			t.Fatalf("non-discovery event added for non-Claude session: %#v", event)
		}
	}
}
