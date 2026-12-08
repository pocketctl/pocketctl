package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
)

func TestDaemonStatusOptions(t *testing.T) {
	for _, tc := range []struct {
		args           []string
		limit          int
		pager, invalid bool
	}{
		{nil, 10, false, false},
		{[]string{"--limit", "30"}, 30, false, false},
		{[]string{"--all"}, 0, false, false},
		{[]string{"--pager"}, 0, true, false},
		{[]string{"--limit", "0"}, 0, false, true},
		{[]string{"--limit", "-1"}, 0, false, true},
		{[]string{"--all", "--limit", "10"}, 0, false, true},
		{[]string{"--pager", "--all"}, 0, false, true},
		{[]string{"unexpected"}, 0, false, true},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			got, err := parseDaemonStatusOptions(tc.args, io.Discard)
			if (err != nil) != tc.invalid {
				t.Fatalf("error = %v", err)
			}
			if !tc.invalid && (got.limit != tc.limit || got.pager != tc.pager) {
				t.Fatalf("options = %+v", got)
			}
		})
	}
}

func TestDaemonStatusShowsStartupPolicy(t *testing.T) {
	previous := i18n.Current()
	t.Cleanup(func() { i18n.Set(previous) })
	home := t.TempDir()
	rootA := filepath.Join(home, "first project")
	rootB := filepath.Join(home, "另一个项目")
	state := daemon.DaemonState{PID: os.Getpid()}
	verify := func(int, string) (bool, error) { return true, nil }
	for _, tc := range []struct {
		name       string
		lang       i18n.Lang
		policy     *config.DaemonSecurityPolicy
		roots      []string
		permission string
	}{
		{
			name: "missing policy", lang: i18n.English,
			roots: []string{"unknown"}, permission: "unknown",
		},
		{
			name: "multiple roots and opt-in", lang: i18n.Chinese,
			policy: &config.DaemonSecurityPolicy{
				AllowedCwdRoots: []string{rootA, rootB}, AllowDangerousRemotePermissions: true, TrustedActionPolicy: "off",
			},
			roots: []string{rootA, rootB}, permission: "已启用",
		},
		{
			name: "single root and opt-out", lang: i18n.English,
			policy: &config.DaemonSecurityPolicy{AllowedCwdRoots: []string{home}, TrustedActionPolicy: "off"},
			roots:  []string{home}, permission: "disabled",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i18n.Set(tc.lang)
			t.Setenv("HOME", t.TempDir())
			if tc.policy != nil {
				if err := config.SaveDaemonSecurityPolicy(*tc.policy); err != nil {
					t.Fatal(err)
				}
			}
			var out bytes.Buffer
			renderVerifiedDaemonStatus(&out, state, state.PID, verify)
			if count := strings.Count(out.String(), "--allowed-cwd-root: "); count != len(tc.roots) {
				t.Fatalf("got %d root lines, want %d: %s", count, len(tc.roots), out.String())
			}
			for _, root := range tc.roots {
				if !strings.Contains(out.String(), "--allowed-cwd-root: "+root+"\n") {
					t.Errorf("missing root %q: %s", root, out.String())
				}
			}
			if !strings.Contains(out.String(), "--allow-dangerous-remote-permissions: "+tc.permission+"\n") {
				t.Errorf("wrong permission: %s", out.String())
			}
		})
	}
}

func TestDaemonStatusSessionsRecentLimit(t *testing.T) {
	base := time.Date(2026, 9, 9, 12, 0, 0, 0, time.UTC)
	var sessions []daemon.SessionState
	for i := 0; i < 12; i++ {
		sessions = append(sessions, daemon.SessionState{SessionID: fmt.Sprintf("s%02d", i), Cwd: fmt.Sprintf("/project-%02d", i), LastActivityAt: base.Add(time.Duration(i) * time.Minute)})
	}
	// Start time is the fallback when no activity has been recorded.
	sessions[11].StartedAt, sessions[11].LastActivityAt = base.Add(time.Hour), time.Time{}
	var out bytes.Buffer
	renderDaemonStatusSessions(&out, sessions, 10)
	got := out.String()
	if strings.Contains(got, "/project-00") || strings.Contains(got, "/project-01") || strings.Count(got, "/project-") != 10 {
		t.Fatalf("wrong visible sessions: %s", got)
	}
	if strings.Index(got, "/project-11") > strings.Index(got, "/project-10") || !strings.Contains(got, "--pager") {
		t.Fatalf("wrong order or missing hint: %s", got)
	}
	if sessions[0].SessionID != "s00" {
		t.Fatal("mutated source order")
	}
	out.Reset()
	renderDaemonStatusSessions(&out, sessions, 0)
	if strings.Count(out.String(), "/project-") != 12 || strings.Contains(out.String(), "--pager") {
		t.Fatalf("all sessions: %s", out.String())
	}
}

func TestDaemonStatusCellSingleLine(t *testing.T) {
	if got := statusCell("path\n\t\x1bname", 48); strings.ContainsAny(got, "\n\t\x1b") {
		t.Fatalf("control characters: %q", got)
	}
	if got := statusCell(strings.Repeat("x", 60), 48); len(got) != 48 || !strings.HasSuffix(got, "...") {
		t.Fatalf("truncation: %q", got)
	}
}
