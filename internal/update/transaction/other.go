//go:build !linux && !darwin

package transaction

import (
	"context"
	"errors"

	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/session"
)

func TakeHandoff() (*session.DaemonHandoff, error)          { return nil, nil }
func Supported() bool                                       { return false }
func Request(string, string, string, bool) (string, string) { return "failed", "unsupported_service" }
func Confirm(string, string) (string, string)               { return "failed", "unsupported_service" }
func Command([]string, string) error {
	return errors.New("remote update requires a supervised macOS or Linux user daemon")
}

func InProgress() bool                                                 { return false }
func Admission(context.Context, *session.SessionManager, func() error) {}

func BeginLocalUpdate() (func(), error)                 { return func() {}, nil }
func BeginProtectedLocalInstall(string) (func(), error) { return func() {}, nil }

func UpdatePolicy(string) error { return errors.New(i18n.T("update_policy.unsupported")) }
