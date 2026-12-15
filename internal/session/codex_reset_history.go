package session

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type CodexResetEvent struct {
	Kind       string `json:"kind"`
	OccurredAt int64  `json:"occurred_at"`
}
type CodexResetHistory struct {
	Kind    string            `json:"kind"`
	ScopeID string            `json:"scope_id"`
	Events  []CodexResetEvent `json:"events"`
}

const historyEndpoint = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/history"

var errHistoryUnavailable = errors.New("quota_unavailable")
var errHistoryAuth = errors.New("quota_authentication_required")
var errHistoryChanged = errors.New("quota_account_changed")

func historyIdentity(id, email string) [32]byte {
	return sha256.Sum256([]byte(id + "\x00" + strings.ToLower(email)))
}

// Only use the selected home's file-backed ChatGPT login. Token claims are a
// consistency check against App Server, never proof of authentication.
func historyCredentials(home string, identity [32]byte) (string, string, error) {
	var auth struct {
		Mode   string `json:"auth_mode"`
		Tokens struct {
			Token   string `json:"access_token"`
			Account string `json:"account_id"`
		} `json:"tokens"`
	}
	f, err := os.Open(filepath.Join(home, "auth.json"))
	if err != nil {
		return "", "", errHistoryAuth
	}
	defer f.Close()
	if json.NewDecoder(io.LimitReader(f, 2<<20)).Decode(&auth) != nil || auth.Mode != "chatgpt" {
		return "", "", errHistoryAuth
	}
	token, id := auth.Tokens.Token, auth.Tokens.Account
	parts := strings.Split(token, ".")
	if len(parts) != 3 || len(token) > 32768 || id == "" || len(id) > 256 || strings.ContainsAny(id+token, "\r\n") {
		return "", "", errHistoryAuth
	}
	data, err := base64.RawURLEncoding.DecodeString(parts[1])
	var claims struct {
		Profile struct {
			Email string `json:"email"`
		} `json:"https://api.openai.com/profile"`
		Auth struct {
			ID string `json:"chatgpt_account_id"`
		} `json:"https://api.openai.com/auth"`
	}
	if err != nil || json.Unmarshal(data, &claims) != nil || claims.Profile.Email == "" {
		return "", "", errHistoryAuth
	}
	if claims.Auth.ID != id || historyIdentity(id, claims.Profile.Email) != identity {
		return "", "", errHistoryChanged
	}
	return token, id, nil
}

func (sm *SessionManager) ReadCodexResetHistory(ctx context.Context, homeID, scope string) (*CodexResetHistory, error) {
	coord, profile, err := sm.CodexRuntimeProvider().coordinatorForHomeID(homeID)
	if err != nil || len(scope) != 32 {
		return nil, errors.New("invalid_request")
	}
	stamp, err := codexQuotaAuthStamp(profile.Home)
	if err != nil {
		return nil, errHistoryAuth
	}
	revision := coord.quotaRevision.Load()
	snapshot, err := sm.ReadCodexHostRateLimits(ctx, homeID)
	if err != nil {
		return nil, err
	}
	if snapshot.Status != "ok" || snapshot.ScopeID != scope || snapshot.CodexHomeID != profile.ID {
		return nil, errHistoryChanged
	}
	token, id, err := historyCredentials(profile.Home, snapshot.historyIdentity)
	if err != nil {
		return nil, err
	}
	valid := func() bool {
		after, e := codexQuotaAuthStamp(profile.Home)
		return e == nil && stamp == after && coord.quotaRevision.Load() == revision
	}
	if !valid() {
		return nil, errHistoryChanged
	}
	events, err := fetchResetHistory(ctx, http.DefaultTransport, token, id, time.Now())
	if !valid() {
		return nil, errHistoryChanged
	}
	if err != nil {
		return nil, err
	}
	return &CodexResetHistory{Kind: "codex_reset_history", ScopeID: scope, Events: events}, nil
}

// Pagination is private to the daemon. Never send an upstream cursor or
// event identifier to a client, or return a partial history as complete.
func fetchResetHistory(ctx context.Context, transport http.RoundTripper, token, id string, now time.Time) ([]CodexResetEvent, error) {
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	events := []CodexResetEvent{}
	seen := map[string]bool{}
	cursors := map[string]bool{}
	cursor := ""
	for i := 0; i < 20; i++ {
		endpoint := historyEndpoint
		if cursor != "" {
			endpoint += "?cursor=" + url.QueryEscape(cursor)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, errHistoryUnavailable
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("ChatGPT-Account-Id", id)
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return nil, errHistoryUnavailable
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024+1))
		resp.Body.Close()
		if resp.StatusCode == 401 || resp.StatusCode == 403 {
			return nil, errHistoryAuth
		}
		if err != nil || resp.StatusCode != 200 || len(body) > 512*1024 {
			return nil, errHistoryUnavailable
		}
		var page struct {
			Events []struct {
				ID   string    `json:"id"`
				Kind string    `json:"kind"`
				At   time.Time `json:"occurred_at"`
			} `json:"events"`
			Next string `json:"next_cursor"`
		}
		if json.Unmarshal(body, &page) != nil || page.Events == nil {
			return nil, errHistoryUnavailable
		}
		for _, e := range page.Events {
			if e.ID == "" || e.At.IsZero() || (e.Kind != "granted" && e.Kind != "used") {
				return nil, errHistoryUnavailable
			}
			if seen[e.ID] || e.At.Before(now.Add(-30*24*time.Hour)) || e.At.After(now) {
				continue
			}
			seen[e.ID] = true
			events = append(events, CodexResetEvent{e.Kind, e.At.Unix()})
			if len(events) > 512 {
				return nil, errHistoryUnavailable
			}
		}
		if page.Next == "" {
			sort.SliceStable(events, func(i, j int) bool { return events[i].OccurredAt > events[j].OccurredAt })
			return events, nil
		}
		if cursors[page.Next] || len(page.Next) > 4096 {
			return nil, errHistoryUnavailable
		}
		cursor = page.Next
		cursors[cursor] = true
	}
	return nil, errHistoryUnavailable
}
