package main

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/update/transaction"
)

func recoverCodexAtStartup(ctx context.Context, sm *session.SessionManager, st daemon.DaemonState) error {
	plan, deadline := transaction.StartupRecovery(st)
	if !plan.Live() {
		deadline = time.Now().Add(20 * time.Second)
	} else {
		// Leave the worker time to verify the image and confirm over Relay.
		deadline = deadline.Add(-5 * time.Second)
	}
	recovery, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	return sm.CodexRuntimeProvider().RecoverForUpdate(recovery, plan)
}

func transactionHandoff() (*session.DaemonHandoff, error) { return transaction.TakeHandoff() }
func remoteDaemonUpdateSupported() bool                   { return transaction.Supported() }
func handleRemoteDaemonUpdate(taskID, source, target string, busy bool) (string, string) {
	return transaction.Request(taskID, source, target, busy)
}
func confirmRemoteDaemonUpdate(taskID, target string, sm *session.SessionManager) (string, string) {
	return transaction.ConfirmSessions(taskID, target, sm)
}
func remoteUpdateRecovery(taskID, target string, sm *session.SessionManager) *session.RecoveryReport {
	return transaction.RecoveryStatus(taskID, target, sm)
}
func handleRemoteUpdateCLI(args []string) error { return transaction.Command(args, version) }

func remoteDaemonUpdateInProgress() bool { return transaction.InProgress() }
func runRemoteUpdateAdmission(ctx context.Context, sm *session.SessionManager, refresh func() error) {
	transaction.Admission(ctx, sm, refresh)
}

func beginLocalDaemonUpdate() (func(), error) { return transaction.BeginLocalUpdate() }
func beginProtectedLocalInstall(path string) (func(), error) {
	return transaction.BeginProtectedLocalInstall(path)
}

func handleDaemonUpdatePolicy(args []string) error {
	if len(args) == 1 {
		switch args[0] {
		case "-h", "--help", "help":
			fmt.Println(i18n.T("update_policy.help"))
			return nil
		case "status", "enable", "disable":
			return transaction.UpdatePolicy(args[0])
		}
	}
	return errors.New(i18n.T("update_policy.usage"))
}
