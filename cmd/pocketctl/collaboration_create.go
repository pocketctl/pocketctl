package main

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/ws"
)

func registerCollaborationSession(ctx context.Context, grants *memorycontext.GrantClient, requestID, sessionID string) error {
	if grants == nil {
		return fmt.Errorf("collaboration_session_registration_failed: registration transport unavailable")
	}
	// Retry only this idempotent registration, after the native thread is created
	// and before any prompt is admitted. A late ACK belongs to its original attempt.
	registrationCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	correlation := "team-register-" + requestID
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if err = registrationCtx.Err(); err != nil {
			break
		}
		if _, err = grants.RegisterSession(registrationCtx, correlation, sessionID); err == nil {
			return nil
		}
		if attempt == 2 || (!errors.Is(err, memorycontext.ErrSessionRegistrationBusy) && !errors.Is(err, context.DeadlineExceeded)) {
			break
		}
		select {
		case <-registrationCtx.Done():
			return fmt.Errorf("collaboration_session_registration_failed: %w", registrationCtx.Err())
		case <-time.After(50 * time.Millisecond):
		}
		correlation = "team-register-" + uuid.NewString()
	}
	return fmt.Errorf("collaboration_session_registration_failed: %w", err)
}

// A Team create runs outside the command loop so that loop can deliver the
// registration ACK. Unlike personal Memory's optional enrichment, registration
// is required before any Team turn or accepted delivery receipt.
func runCollaborationSessionCreate(ctx context.Context, client *ws.Client, sm *session.SessionManager,
	cmd protocol.ClientMessage, stateDirty *atomic.Bool, grants *memorycontext.GrantClient) {
	// With very fast Codex turns, output can race the Team binding. Register
	// the gate before the first prompt and release after all durable receipts.
	var releaseOutput func()
	defer func() {
		if releaseOutput != nil {
			releaseOutput()
		}
	}()
	nativeSessionID, err := sm.CreateCollaborationSessionRegistered(ctx, cmd.Collaboration, cmd.TeamContext, cmd.Agent, cmd.Content,
		func(ctx context.Context, id string) error {
			if err := registerCollaborationSession(ctx, grants, cmd.RequestID, id); err != nil {
				return err
			}
			if cmd.Collaboration != nil && cmd.Collaboration.CodexFreshThread {
				releaseOutput = client.HoldTeamOutput(id)
			}
			return nil
		})
	if err != nil {
		status, reason := "rejected", classifyCreateError(err)
		if errors.Is(err, session.ErrCollaborationDuplicateCall) {
			reason = "duplicate_request"
		}
		if cmd.Collaboration != nil && cmd.Collaboration.CodexFreshThread && session.IsNativeSessionCreateUncertain(err) {
			status, reason = "uncertain", "native_session_create_uncertain"
		}
		if cmd.TeamContext != nil {
			client.SendMsg(protocol.DaemonEvent{Type: "collaboration_context_receipt", RequestID: cmd.RequestID,
				MsgID: cmd.MsgID, SessionID: nativeSessionID, Status: status, Reason: err.Error(), Collaboration: cmd.Collaboration, TeamContext: cmd.TeamContext})
		}
		client.SendMsg(protocol.DaemonEvent{Type: "collaboration_dispatch_receipt", RequestID: cmd.RequestID,
			MsgID: cmd.MsgID, SessionID: nativeSessionID, Status: status, Reason: reason, Error: err.Error(), Collaboration: cmd.Collaboration, CodeWorkspaceReceipt: sm.TeamCodeWorkspaceReceipt(cmd.Collaboration, nativeSessionID, err)})
		return
	}
	cwd, _ := sm.GetSessionCwd(nativeSessionID)
	event := protocol.DaemonEvent{Type: "session_created", SessionID: nativeSessionID,
		RequestID: cmd.RequestID, ReservationID: quotaReservationID(cmd.QuotaGrant), Agent: cmd.Agent,
		Cwd: cwd, Collaboration: cmd.Collaboration}
	setSessionControlMetadata(&event, sm, nativeSessionID)
	client.SendMsg(event)
	sm.RecheckNativeTitleAfterAnnouncement(&event, time.Now())
	if receipt := sm.TeamConfigReceipt(ctx, cmd.Collaboration, nativeSessionID); receipt != nil {
		client.SendMsg(*receipt)
	}
	stateDirty.Store(true)
	if cmd.TeamContext != nil {
		client.SendMsg(protocol.DaemonEvent{Type: "collaboration_context_receipt", SessionID: nativeSessionID,
			RequestID: cmd.RequestID, MsgID: cmd.MsgID, Status: "accepted", Collaboration: cmd.Collaboration, TeamContext: cmd.TeamContext})
	}
	client.SendMsg(protocol.DaemonEvent{Type: "collaboration_dispatch_receipt", SessionID: nativeSessionID,
		RequestID: cmd.RequestID, MsgID: cmd.MsgID, Status: "accepted", Collaboration: cmd.Collaboration, CodeWorkspaceReceipt: sm.TeamCodeWorkspaceReceipt(cmd.Collaboration, nativeSessionID, nil)})
	if cmd.Agent == "agentteams" {
		sm.BeginAgentTeamsCall(ctx, cmd.Collaboration.CallID)
	}
}
