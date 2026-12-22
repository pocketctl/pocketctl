//go:build !linux && !darwin

package transaction

import (
	"context"
	"errors"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/session"
)

func StartupRecovery(daemon.DaemonState) (session.UpdatePlan, time.Time) {
	return session.UpdatePlan{}, time.Time{}
}
func TakeHandoff() (*session.DaemonHandoff, error)          { return nil, nil }
func Supported() bool                                       { return false }
func Request(string, string, string, bool) (string, string) { return "failed", "unsupported_service" }
func Confirm(string, string) (string, string)               { return "failed", "unsupported_service" }
func ConfirmSessions(id, target string, _ *session.SessionManager) (string, string) {
	return Confirm(id, target)
}
func RecoveryStatus(string, string, *session.SessionManager) *session.RecoveryReport { return nil }
func Command([]string, string) error {
	return errors.New("remote update requires a supervised macOS or Linux user daemon")
}

func InProgress() bool                                                 { return false }
func Admission(context.Context, *session.SessionManager, func() error) {}

func BeginLocalUpdate() (func(), error)                 { return func() {}, nil }
func BeginProtectedLocalInstall(string) (func(), error) { return func() {}, nil }

func UpdatePolicy(string) error { return errors.New(i18n.T("update_policy.unsupported")) }
