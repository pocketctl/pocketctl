package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/api"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/ws"
)

func resolveDaemonID(explicit string) string {
	if explicit != "" {
		return explicit
	}
	if id := os.Getenv("POCKETCTL_DAEMON_ID"); id != "" {
		return id
	}
	if state, err := daemon.ReadState(); err == nil && state.DaemonID != "" {
		return state.DaemonID
	}
	return daemon.MachineID()
}

func relayIdentity(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	switch u.Scheme {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	}
	u.Host = strings.ToLower(u.Host)
	if (u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	u.Path = strings.TrimSuffix(strings.TrimSuffix(u.Path, "/"), "/ws")
	return u.String()
}

func replayOwnerKey(relay, accountID string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(relayIdentity(relay)+"\x00"+accountID)))
}

func daemonReplayDir(relay, accountID string) (string, error) {
	dir, err := config.ConfigDir()
	if err != nil {
		return "", err
	}
	owner, err := config.LoadLegacyReplayOwner()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	// Existing installations keep their legacy path until the next verified login.
	if owner == "" {
		return dir, nil
	}
	if accountID == "" {
		return "", errors.New("cannot determine the replay queue owner")
	}
	key := replayOwnerKey(relay, accountID)
	if key == owner {
		return dir, nil
	}
	return filepath.Join(dir, "accounts", key), nil
}

// Serialize both processes from reading the existing account through saving
// the replacement/rotated pair. The kernel releases this lock on process exit.
func acquireAccountLock() (io.Closer, error) {
	path, err := config.AuthPath()
	if err != nil {
		return nil, err
	}
	locker := platform.NewLogicalLocker("auth-credentials")
	deadline := time.Now().Add(10 * time.Second)
	for {
		lock, err := locker.Acquire(path + ".lock")
		if !errors.Is(err, platform.ErrInstanceLockHeld) {
			return lock, err
		}
		if time.Now().After(deadline) {
			return nil, errAccountBusy
		}
		time.Sleep(50 * time.Millisecond)
	}
}

var errAccountBusy = errors.New("another credential update is in progress; retry shortly")

func loadStartupToken() (string, error) {
	lock, err := acquireAccountLock()
	if err != nil {
		return "", err
	}
	defer lock.Close()
	return config.LoadToken()
}

func matchesDaemonAccount(state *daemon.DaemonState, relay, access, accountID string) bool {
	if state == nil || accountID == "" || relayIdentity(state.RelayURL) != relayIdentity(relay) {
		return false
	}
	if state.AccountID != "" {
		return state.AccountID == accountID
	}
	// Legacy snapshots record the login email but do not have a numeric ID.
	email, _ := api.ParseJWTEmail(access)
	return email != "" && strings.EqualFold(state.AccountEmail, email)
}

func wasRegistrationRejected(state *daemon.DaemonState) bool {
	if state == nil {
		return false
	}
	switch state.ConnectionReason {
	case "registration_rejected", "daemon_owned_by_other_user", "host_quota_exceeded", "machine_already_online", "upgrade_required", "token_revoked", "auth_required":
		return true
	}
	return false
}

// Both login methods arrive here after verification. Keep the candidate pair
// in this process until the old runtime and the Relay binding allow the switch.
func finishDaemonLogin(apiURL, relayURL, access, refresh string) (string, error) {
	lock, err := acquireAccountLock()
	if err != nil {
		return "", err
	}
	defer lock.Close()
	storedRelay, stored, _, err := config.LoadAuth()
	// A verified login can repair malformed legacy JSON once the Relay has
	// checked the host. Permission and I/O failures still require intervention.
	var syntax *json.SyntaxError
	var field *json.UnmarshalTypeError
	damaged := errors.As(err, &syntax) || errors.As(err, &field)
	if err != nil && !damaged && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	state, err := daemon.ReadState()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	pid, running, err := daemon.RuntimeStatus()
	if err != nil {
		return "", err
	}
	if running {
		if state == nil || pid != state.PID {
			return "", errors.New(i18n.T("login.runtime_uncertain"))
		}
		verified, err := daemon.VerifyRuntimeIdentity(pid, state.RuntimeInstanceToken)
		if err != nil || !verified {
			return "", errors.New(i18n.T("login.runtime_uncertain"))
		}
	}

	target, err := api.ParseJWTAccountID(access)
	if err != nil {
		return "", err
	}
	oldID, _ := api.ParseJWTAccountID(stored)
	switching := damaged || stored != "" && (relayIdentity(storedRelay) != relayIdentity(relayURL) || oldID != target)
	if state != nil && !matchesDaemonAccount(state, relayURL, access, target) {
		switching = true
	}
	blockedBefore := wasRegistrationRejected(state)
	id := resolveDaemonID("")
	if !running || switching || !state.Connected || blockedBefore {
		// A custom ID for the next start must not hide the binding of the
		// daemon being transferred on the same Relay.
		if switching && state != nil && state.DaemonID != "" && state.DaemonID != id && relayIdentity(state.RelayURL) == relayIdentity(relayURL) {
			reason, err := probeLoginRegistration(apiURL, access, state.DaemonID, true)
			if err != nil {
				return "", err
			}
			if reason == "daemon_owned_by_other_user" {
				return "", errors.New(registrationGuidance(reason, state.DaemonID))
			}
		}
		reason, err := probeLoginRegistration(apiURL, access, id, switching || blockedBefore)
		if err != nil {
			return "", err
		}
		if reason != "" {
			return "", errors.New(registrationGuidance(reason, id))
		}
	}
	if running && switching {
		return "", errors.New(i18n.T("login.stop_to_switch", id))
	}
	// A previous CLI may already have overwritten auth.json while the old
	// host binding was still active. Preserve an unattributable legacy queue
	// on disk; a new account starts with its own spool and ACK directory.
	legacyOwner := "unverified"
	if !blockedBefore && matchesDaemonAccount(state, storedRelay, stored, oldID) && (state.Connected || !state.LastACKAt.IsZero()) {
		legacyOwner = replayOwnerKey(storedRelay, oldID)
	}
	if err := config.SaveAuthWithReplayOwner(relayURL, access, refresh, legacyOwner); err != nil {
		return "", errors.New(i18n.T("login.save_failed", err))
	}
	if running {
		if state.Connected {
			return "login.already_connected", nil
		}
		return "login.reload_runtime", nil
	}
	if switching || blockedBefore {
		return "login.start_after_switch", nil
	}
	return "login.next_step", nil
}

func probeLoginRegistration(apiURL, access, id string, required bool) (string, error) {
	reason, err := api.CheckDaemonRegistration(context.Background(), apiURL, access, id)
	// Earlier Relays support ordinary first/same-account login. They cannot
	// attest that a previous binding was released.
	if errors.Is(err, api.ErrRegistrationCheckUnsupported) {
		if required {
			return "", errors.New(i18n.T("login.upgrade_relay"))
		}
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("%s: %w", i18n.T("login.check_failed"), err)
	}
	return reason, nil
}

func registrationGuidance(reason, id string) string {
	switch reason {
	case "daemon_owned_by_other_user":
		if hostname, err := os.Hostname(); err == nil && hostname != id {
			id = fmt.Sprintf("%s (%s)", hostname, id)
		}
		return i18n.T("login.host_owned", id)
	case "host_quota_exceeded":
		return i18n.T("login.host_quota")
	case "machine_already_online":
		return i18n.T("login.machine_online")
	case "upgrade_required":
		return i18n.T("login.upgrade_required")
	default:
		return i18n.T("login.registration_rejected", fmt.Sprintf("%q", reason))
	}
}

func refreshRunningDaemonToken(ctx context.Context, relayURL, accountID, machineID string) (string, error) {
	lock, err := acquireAccountLock()
	if errors.Is(err, errAccountBusy) {
		return "", err
	}
	if err != nil {
		return "", ws.ErrRefreshStorageUnavailable
	}
	defer lock.Close()
	// A standalone --token (or a CLI with a different saved account) must
	// never refresh this running daemon using another principal's credential.
	load := func() (string, string, string, error) {
		savedRelay, access, refresh, err := config.LoadAuth()
		if err == nil {
			savedID, _ := api.ParseJWTAccountID(access)
			if accountID == "" || savedID != accountID || relayIdentity(savedRelay) != relayIdentity(relayURL) {
				return "", "", "", ws.ErrRefreshAccountChanged
			}
		}
		return savedRelay, access, refresh, err
	}
	exchange := func(ctx context.Context, base, refreshToken, machine string) (string, string, error) {
		access, rotated, err := api.RefreshTokenContext(ctx, base, refreshToken, machine)
		if err != nil {
			return "", "", err
		}
		rotatedID, err := api.ParseJWTAccountID(access)
		if err != nil || rotatedID != accountID {
			return "", "", ws.ErrRefreshAccountChanged
		}
		return access, rotated, nil
	}
	return refreshDaemonToken(ctx, machineID, load, exchange, config.SaveAuth)
}
