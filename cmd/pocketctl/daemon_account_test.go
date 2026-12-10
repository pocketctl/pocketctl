package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/ws"
)

func switchTestToken(id int) string {
	claims := fmt.Sprintf(`{"userId":%d,"email":"user%d@example.test"}`, id, id)
	return "e30." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + ".fixture"
}

func isolatedLoginHome(t *testing.T) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
	t.Setenv("POCKETCTL_DAEMON_ID", "test-alias")
}

func TestSwitchPreservesCredentialsUntilHostReleased(t *testing.T) {
	for _, tc := range []struct {
		name           string
		status         int
		body           string
		oldID          int
		legacyRejected bool
		allow          bool
	}{
		{"bound elsewhere", 200, `{"allowed":false,"reason":"daemon_owned_by_other_user"}`, 1, false, false},
		{"quota exhausted", 200, `{"allowed":false,"reason":"host_quota_exceeded"}`, 1, false, false},
		{"released", 200, `{"allowed":true}`, 1, false, true},
		{"offline", 503, "", 1, false, false},
		{"no decision", 200, "{}", 1, false, false},
		{"old relay switch", 404, "", 1, false, false},
		{"old relay same account", 404, "", 2, false, true},
		{"old release already saved target", 404, "", 2, true, false},
		{"legacy split recovered", 200, `{"allowed":true}`, 2, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolatedLoginHome(t)
			before, target := switchTestToken(tc.oldID), switchTestToken(2)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					ID string `json:"daemon_id"`
				}
				if r.Method != "POST" || r.URL.Path != "/api/daemons/check-registration" || r.Header.Get("Authorization") != "Bearer "+target || json.NewDecoder(r.Body).Decode(&body) != nil || body.ID != "test-alias" {
					t.Error("unexpected registration check")
				}
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer srv.Close()
			relay := strings.Replace(srv.URL, "http:", "ws:", 1) + "/ws"
			if err := config.SaveAuth(relay, before, "old-refresh"); err != nil {
				t.Fatal(err)
			}
			if tc.legacyRejected {
				err := daemon.WriteState(&daemon.DaemonState{DaemonID: "test-alias", RelayURL: relay, AccountEmail: "user2@example.test", ConnectionStatus: "stopped", ConnectionReason: "registration_rejected"})
				if err != nil {
					t.Fatal(err)
				}
			}
			_, err := finishDaemonLogin(srv.URL, relay, target, "new-refresh")
			if (err == nil) != tc.allow {
				t.Fatalf("login error %v", err)
			}
			_, got, rt, err := config.LoadAuth()
			if err != nil {
				t.Fatal(err)
			}
			if tc.allow && (got != target || rt != "new-refresh") {
				t.Fatal("new credentials not saved")
			}
			if !tc.allow && (got != before || rt != "old-refresh") {
				t.Fatal("prior credentials changed")
			}
		})
	}
}

func TestSwitchRequiresOldRuntimeToStopEvenAfterPreflight(t *testing.T) {
	isolatedLoginHome(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"allowed":true}`) }))
	defer srv.Close()
	relay := srv.URL + "/ws"
	a, b := switchTestToken(1), switchTestToken(2)
	if err := config.SaveAuth(relay, a, "refresh-a"); err != nil {
		t.Fatal(err)
	}
	lock, err := daemon.AcquireInstanceLock()
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	token, err := daemon.CurrentInstanceToken()
	if err != nil {
		t.Fatal(err)
	}
	if err := daemon.WritePID(os.Getpid()); err != nil {
		t.Fatal(err)
	}
	if err := daemon.WriteState(&daemon.DaemonState{PID: os.Getpid(), RuntimeInstanceToken: token, RelayURL: relay, AccountID: "1", AccountEmail: "user1@example.test", Connected: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := finishDaemonLogin(srv.URL, relay, b, "refresh-b"); err == nil || !strings.Contains(err.Error(), "pocketctl daemon stop") {
		t.Fatalf("unexpected switch result: %v", err)
	}
	if step, err := finishDaemonLogin(srv.URL, relay, a, "renew-a"); err != nil || step != "login.already_connected" {
		t.Fatalf("same-account login: %q %v", step, err)
	}
}

func TestConcurrentRotationAndSwitch(t *testing.T) {
	isolatedLoginHome(t)
	a, b := switchTestToken(1), switchTestToken(2)
	rotating, release := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/refresh":
			close(rotating)
			<-release
			json.NewEncoder(w).Encode(map[string]string{"access_token": a, "refresh_token": "rotated-a"})
		case "/api/daemons/check-registration":
			fmt.Fprint(w, `{"allowed":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	relay := strings.Replace(srv.URL, "http:", "ws:", 1) + "/ws"
	if err := config.SaveAuth(relay, a, "refresh-a"); err != nil {
		t.Fatal(err)
	}
	rotated, switched := make(chan error, 1), make(chan error, 1)
	go func() {
		_, err := refreshRunningDaemonToken(context.Background(), relay, "1", "test-machine")
		rotated <- err
	}()
	select {
	case <-rotating:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("rotation did not reach relay")
	}
	go func() { _, err := finishDaemonLogin(srv.URL, relay, b, "refresh-b"); switched <- err }()
	close(release)
	if err := <-rotated; err != nil {
		t.Fatal(err)
	}
	if err := <-switched; err != nil {
		t.Fatal(err)
	}
	if _, err := refreshRunningDaemonToken(context.Background(), relay, "1", "test-machine"); !errors.Is(err, ws.ErrRefreshAccountChanged) {
		t.Fatalf("stale daemon refresh: %v", err)
	}
	if _, err := refreshRunningDaemonToken(context.Background(), "https://other.example", "2", "test-machine"); !errors.Is(err, ws.ErrRefreshAccountChanged) {
		t.Fatalf("wrong relay refresh: %v", err)
	}
	_, access, rt, err := config.LoadAuth()
	if err != nil || access != b || rt != "refresh-b" {
		t.Fatal("rotation clobbered new login")
	}
}

func TestStatusDistinguishesBindingFromQuota(t *testing.T) {
	defer i18n.Set(i18n.English)
	for _, lang := range []i18n.Lang{i18n.English, i18n.Chinese} {
		i18n.Set(lang)
		for _, reason := range []string{"daemon_owned_by_other_user", "host_quota_exceeded"} {
			var output strings.Builder
			renderDaemonAuthNotice(&output, daemon.DaemonState{DaemonID: "device-42", ConnectionStatus: "stopped", ConnectionReason: reason})
			if output.Len() == 0 || (reason == "daemon_owned_by_other_user") != strings.Contains(output.String(), "device-42") {
				t.Fatal(output.String())
			}
		}
	}
}

func TestSwitchedAccountsHaveSeparateReplayQueues(t *testing.T) {
	for _, verified := range []bool{true, false} {
		t.Run(fmt.Sprint("prior_owner_verified_", verified), func(t *testing.T) {
			isolatedLoginHome(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"allowed":true}`) }))
			defer srv.Close()
			relay := srv.URL + "/ws"
			a, b := switchTestToken(1), switchTestToken(2)
			if err := config.SaveAuth(relay, a, "refresh-a"); err != nil {
				t.Fatal(err)
			}
			root, err := config.ConfigDir()
			if err != nil {
				t.Fatal(err)
			}
			if verified {
				err = daemon.WriteState(&daemon.DaemonState{AccountID: "1", RelayURL: relay, Connected: true})
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, err = finishDaemonLogin(srv.URL, relay, b, "refresh-b"); err != nil {
				t.Fatal(err)
			}
			dirB, err := daemonReplayDir(relay, "2")
			if err != nil || dirB == root {
				t.Fatal("target would replay legacy events")
			}
			if err = config.SaveAuth(relay, b, "rotated-b"); err != nil {
				t.Fatal(err)
			}
			if _, err = finishDaemonLogin(srv.URL, relay, a, "refresh-a"); err != nil {
				t.Fatal(err)
			}
			dirA, err := daemonReplayDir(relay, "1")
			if err != nil || dirA == dirB || (dirA == root) != verified {
				t.Fatalf("unexpected returning account replay directory: %s", dirA)
			}
			dirBAgain, err := daemonReplayDir(relay, "2")
			if err != nil || dirB != dirBAgain {
				t.Fatal("new login discarded replay owner")
			}
		})
	}
}

func TestRefreshRejectsRotatedPairForAnotherAccount(t *testing.T) {
	isolatedLoginHome(t)
	a, b := switchTestToken(1), switchTestToken(2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{"access_token": b, "refresh_token": "rotated-b"})
	}))
	defer srv.Close()
	if err := config.SaveAuth(srv.URL, a, "mismatched-refresh"); err != nil {
		t.Fatal(err)
	}
	if _, err := refreshRunningDaemonToken(context.Background(), srv.URL, "1", "test-machine"); !errors.Is(err, ws.ErrRefreshAccountChanged) {
		t.Fatalf("unexpected refresh result: %v", err)
	}
	if got, err := config.LoadToken(); err != nil || got != a {
		t.Fatal("published credentials for the wrong account")
	}
}

func TestAccountRelayIdentity(t *testing.T) {
	if relayIdentity("wss://EXAMPLE.test:443/Private/ws/") != relayIdentity("https://example.test/Private") {
		t.Fatal("equivalent relay origins differ")
	}
	if relayIdentity("ws://example.test/Private/ws") == relayIdentity("wss://example.test/private/ws") {
		t.Fatal("separate relay origins merged")
	}
}
