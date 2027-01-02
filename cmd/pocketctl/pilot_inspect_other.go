//go:build !darwin && !linux

package main

import (
	"context"
	"errors"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

func startPilotInspector(_ context.Context, _, _ string, _ *session.SessionManager, _ *session.CwdPolicy) error {
	return errors.New("local pilot inspector unsupported")
}

func checkReviewWorkspace(context.Context, *session.SessionManager, pilotTicket) bool { return false }
func checkReviewFiles(_ *session.SessionManager, t pilotTicket) bool {
	return t.FileVersion == "" && t.FileGrant == ""
}

func remoteReader(*session.SessionManager, string, string) func(context.Context, protocol.ClientMessage) any {
	return nil
}

func remoteReviewContext(ctx context.Context, _ *session.SessionManager, _ protocol.ClientMessage) (context.Context, bool) {
	return ctx, false
}

func prepareEmptyReview(ctx context.Context, _ *protocol.ClientMessage) (context.Context, bool) {
	return ctx, false
}
