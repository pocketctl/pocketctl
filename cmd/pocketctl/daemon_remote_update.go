package main

import (
	"context"
	"errors"
	"fmt"

	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/update/transaction"
)

func transactionHandoff() (*session.DaemonHandoff, error) { return transaction.TakeHandoff() }
func remoteDaemonUpdateSupported() bool                   { return transaction.Supported() }
func handleRemoteDaemonUpdate(taskID, source, target string, busy bool) (string, string) {
	return transaction.Request(taskID, source, target, busy)
}
func confirmRemoteDaemonUpdate(taskID, target string) (string, string) {
	return transaction.Confirm(taskID, target)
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
