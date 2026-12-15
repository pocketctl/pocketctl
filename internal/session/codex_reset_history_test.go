package session

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type historyTransport func(*http.Request) (*http.Response, error)

func (f historyTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func historyResponse(body string) *http.Response {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}
}
func TestCodexResetHistoryPages(t *testing.T) {
	now := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	calls := 0
	transport := historyTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != "GET" || r.URL.Host != "chatgpt.com" || r.URL.Path != "/backend-api/wham/rate-limit-reset-credits/history" || r.Header.Get("Authorization") != "Bearer test" || r.Header.Get("ChatGPT-Account-Id") != "a" {
			t.Fatal("unexpected request")
		}
		if calls == 1 {
			return historyResponse(`{"events":[{"id":"p","kind":"granted","occurred_at":"2026-11-15T00:00:00Z"},{"id":"old","kind":"used","occurred_at":"2026-11-14T23:59:59Z"}],"next_cursor":"cursor+&"}`), nil
		}
		if r.URL.Query().Get("cursor") != "cursor+&" {
			t.Fatal("bad cursor")
		}
		return historyResponse(`{"events":[{"id":"p","kind":"granted","occurred_at":"2026-11-15T00:00:00Z"},{"id":"secret","kind":"used","occurred_at":"2026-12-01T08:00:00.123+08:00"}]}`), nil
	})
	got, err := fetchResetHistory(context.Background(), transport, "test", "a", now)
	raw, _ := json.Marshal(got)
	if err != nil || calls != 2 || len(got) != 2 || got[0].Kind != "used" || got[1].Kind != "granted" || strings.Contains(string(raw), "secret") {
		t.Fatalf("events %s %v", raw, err)
	}
}
func TestCodexResetHistoryRejectsInvalidResults(t *testing.T) {
	for _, body := range []string{`{}`, `{"events":[{}]}`, `{"events":[],"next_cursor":"loop"}`, strings.Repeat(" ", 524289)} {
		got, err := fetchResetHistory(context.Background(), historyTransport(func(*http.Request) (*http.Response, error) { return historyResponse(body), nil }), "", "", time.Now())
		if err == nil || got != nil {
			t.Fatal("expected failure")
		}
	}
	calls := 0
	_, err := fetchResetHistory(context.Background(), historyTransport(func(*http.Request) (*http.Response, error) {
		calls++
		r := historyResponse("")
		r.StatusCode = 302
		r.Header = http.Header{"Location": {"https://elsewhere.invalid"}}
		return r, nil
	}), "", "", time.Now())
	if calls != 1 || err == nil {
		t.Fatal("redirect")
	}
}
func TestCodexResetHistoryChecksLogin(t *testing.T) {
	home := t.TempDir()
	token := "x." + base64.RawURLEncoding.EncodeToString([]byte(`{"https://api.openai.com/profile":{"email":"a@example.test"},"https://api.openai.com/auth":{"chatgpt_account_id":"workspace"}}`)) + ".x"
	data := fmt.Sprintf(`{"auth_mode":"chatgpt","tokens":{"access_token":%q,"account_id":"workspace"}}`, token)
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := historyCredentials(home, historyIdentity("workspace", "b@example.test")); err != errHistoryChanged {
		t.Fatal("wrong user")
	}
	if _, _, err := historyCredentials(home, historyIdentity("workspace", "a@example.test")); err != nil {
		t.Fatal(err)
	}
}

func TestCodexResetHistoryRejectsWrongScopeBeforeHTTP(t *testing.T) {
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	sm, c, rpc, _ := invocationFixture(t)
	sm.CodexRuntimeProvider().coordinator = c
	rpc.results["account/read"] = json.RawMessage(`{"account":{"type":"chatgpt","email":"person@example.test","planType":"plus"}}`)
	rpc.results["account/rateLimits/read"] = json.RawMessage(`{"accountId":"account","rateLimits":{}}`)
	result, err := sm.ReadCodexResetHistory(context.Background(), "", strings.Repeat("b", 32))
	if err != errHistoryChanged || result != nil {
		t.Fatalf("wrong scope: %v", err)
	}
	if _, err = sm.ReadCodexResetHistory(context.Background(), "/unknown", strings.Repeat("a", 32)); err == nil {
		t.Fatal("unconfigured home accepted")
	}
}
