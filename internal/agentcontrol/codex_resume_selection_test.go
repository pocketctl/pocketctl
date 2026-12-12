package agentcontrol

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

const firstResumeThread = "019f0001-0000-7000-8000-000000000001"
const secondResumeThread = "019f0001-0000-7000-8000-000000000002"

type codexHistoryFunc func(context.Context, string, any, any) error

func (f codexHistoryFunc) Call(ctx context.Context, method string, params, result any) error {
	return f(ctx, method, params, result)
}

func TestCodexResumeSelectsScopedHistoryInServerOrder(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "repo")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	project, _ = filepath.EvalSymlinks(project)
	for _, tc := range []struct {
		name                string
		args                []string
		input, want         string
		all, nonInteractive bool
		limit               int
	}{
		{"alias last with prompt", []string{"--dangerously-bypass-approvals-and-sandbox", "-Crepo", "resume", "--last", "--", "--native"}, "", firstResumeThread, false, false, 1},
		{"pick next page", []string{"--profile", "work", "resume", "--all", "--include-non-interactive"}, "n\n1\n", secondResumeThread, true, true, 25},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plan := PlanCodex(tc.args, root)
			var display bytes.Buffer
			calls := 0
			api := codexHistoryFunc(func(_ context.Context, method string, params, result any) error {
				p := params.(map[string]any)
				scope := p["cwd"]
				kinds := []string{"cli", "vscode"}
				if tc.nonInteractive {
					kinds = append(kinds, "exec", "appServer")
				}
				if method != "thread/list" || p["limit"] != tc.limit || p["currentAccountOnly"] != true || p["sortKey"] != "updated_at" || p["archived"] != false || !reflect.DeepEqual(p["sourceKinds"], kinds) || !reflect.DeepEqual(p["modelProviders"], []string{}) || (tc.all && scope != nil) || (!tc.all && scope != project) {
					t.Fatalf("incorrect lookup: %s %#v", method, params)
				}
				page := result.(*codexHistoryPage)
				switch calls {
				case 0:
					page.Data = []codexHistoryThread{{ID: firstResumeThread, Name: "bad\033]visible\007title"}}
					page.NextCursor = "opaque cursor"
				case 1:
					if p["cursor"] != "opaque cursor" {
						t.Fatalf("cursor=%v", p["cursor"])
					}
					page.Data = []codexHistoryThread{{ID: secondResumeThread}}
				default:
					t.Fatal("too many list requests")
				}
				calls++
				return nil
			})
			got, err := chooseCodexResumeThread(context.Background(), api, plan, t.TempDir(), strings.NewReader(tc.input), &display)
			if err != nil || got != tc.want || strings.ContainsAny(display.String(), "\033\007") {
				t.Fatalf("selected=%q err=%v display=%q", got, err, display.String())
			}
			plan.selectThread(got)
			cmd := plan.ManagedArgs("unix:///target.sock")
			if !tc.all && !reflect.DeepEqual(cmd, []string{"--dangerously-bypass-approvals-and-sandbox", "-Crepo", "resume", firstResumeThread, "--remote", "unix:///target.sock", "--", "--native"}) {
				t.Fatalf("rewritten %q", cmd)
			}
		})
	}
}

func TestCodexResumeBlocksUnconfirmedSelections(t *testing.T) {
	for _, tc := range []struct {
		name  string
		args  []string
		page  codexHistoryPage
		input string
	}{
		{"empty", []string{"resume", "--last"}, codexHistoryPage{}, ""},
		{"foreign cwd", []string{"resume", "--last"}, codexHistoryPage{Data: []codexHistoryThread{{ID: firstResumeThread, CWD: "/other/project"}}}, ""},
		{"foreign rollout", []string{"resume", "--all", "--last"}, codexHistoryPage{Data: []codexHistoryThread{{ID: firstResumeThread, Path: "/other/account/rollout.jsonl"}}}, ""},
		{"cancel", []string{"resume"}, codexHistoryPage{Data: []codexHistoryThread{{ID: firstResumeThread}}}, "q\n"},
		{"invalid id", []string{"resume", "--last"}, codexHistoryPage{Data: []codexHistoryThread{{ID: "not-an-id"}}}, ""},
		{"duplicate name", []string{"resume", "name"}, codexHistoryPage{Data: []codexHistoryThread{{ID: firstResumeThread, Name: "name"}, {ID: secondResumeThread, Name: "name"}}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := codexHistoryFunc(func(_ context.Context, method string, _ any, result any) error {
				if method != "thread/list" {
					t.Fatalf("unexpected %s", method)
				}
				*result.(*codexHistoryPage) = tc.page
				return nil
			})
			if id, err := chooseCodexResumeThread(context.Background(), api, PlanCodex(tc.args, t.TempDir()), t.TempDir(), strings.NewReader(tc.input), io.Discard); err == nil || id != "" {
				t.Fatalf("id=%q err=%v", id, err)
			}
		})
	}
}

func TestCodexLauncherPickerAcquiresOnlyExactThread(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell app-server fixture")
	}
	root := t.TempDir()
	resolver := filepath.Join(root, "history-reader")
	// This process only supports initialize + thread/list. Any early attempt
	// to open a thread is rejected before the daemon sees the selected ID.
	script := `#!/bin/sh
read -r init
case "$init" in *'"method":"initialize"'*) ;; *) exit 2;; esac
printf '{"id":1,"result":{"codexHome":"%s"}}\n' "${REPORTED_HOME:-$CODEX_HOME}"
read -r initialized
read -r list
case "$list" in *'"method":"thread/list"'*) ;; *) exit 3;; esac
printf '{"id":2,"result":{"data":[{"id":"` + firstResumeThread + `"},{"id":"` + secondResumeThread + `"}]}}\n'
cat >/dev/null
`
	if err := os.WriteFile(resolver, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name              string
		wrongHome, denied bool
		args              []string
		input, want       string
	}{
		{"selected", false, false, []string{"resume", "--all"}, "2\n", secondResumeThread},
		{"last", false, false, []string{"--dangerously-bypass-approvals-and-sandbox", "resume", "--last", "follow-up"}, "", firstResumeThread},
		{"yolo", false, false, []string{"resume", "--last", "--yolo", "follow-up"}, "", firstResumeThread},
		{"wrong home", true, false, []string{"resume", "--last"}, "", ""},
		{"busy", false, true, []string{"resume", "--last"}, "", firstResumeThread},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls, executed := 0, false
			env := []string{"CODEX_HOME=" + root, "HOME=" + root}
			if tc.wrongHome {
				env = append(env, "REPORTED_HOME="+filepath.Join(root, "different"))
			}
			l := CodexLauncher{
				Stdin: strings.NewReader(tc.input), Environ: func() []string { return env }, ResolveBinary: func() (string, error) { return resolver, nil },
				Acquire: func(_ context.Context, p AcquirePayload) (AcquireResult, error) {
					calls++
					homeID, _ := CodexHomeIDFromEnvironment(env)
					if p.Intent != IntentResume || p.SessionID != tc.want || p.CodexHomeID != homeID || p.CWD != root {
						t.Fatalf("acquire=%+v", p)
					}
					if p.ResumeFullAccess != (tc.name == "last" || tc.name == "yolo") {
						t.Fatalf("full access request = %t", p.ResumeFullAccess)
					}
					if tc.denied {
						return AcquireResult{}, errors.New("busy")
					}
					return AcquireResult{Mode: string(LaunchManaged), RealBinary: resolver, RemoteURI: "unix:///current.sock", ResolvedSessionID: p.SessionID, ResumeFullAccessConfirmed: p.ResumeFullAccess}, nil
				}, Execute: func(s ExecSpec) error {
					executed = true
					actual := strings.Join(s.Args, " ")
					if !strings.Contains(actual, "resume "+tc.want) || !strings.Contains(actual, "--remote unix:///current.sock") || strings.Contains(actual, "--last") || strings.Contains(actual, "--yolo") || strings.Contains(actual, "--dangerously-bypass-approvals-and-sandbox") {
						t.Fatal(actual)
					}
					return nil
				},
			}
			err := l.Run(context.Background(), tc.args, root)
			if tc.wrongHome {
				if err == nil || !strings.Contains(err.Error(), "different CODEX_HOME") || executed || calls > 0 {
					t.Fatalf("err=%v executed=%t calls=%d", err, executed, calls)
				}
			} else if calls != 1 || executed == tc.denied || (err != nil) != tc.denied {
				t.Fatalf("err=%v executed=%t calls=%d", err, executed, calls)
			}
		})
	}
}

func TestCodexResumeNameRequiresStableRead(t *testing.T) {
	plan := PlanCodex([]string{"resume", "pinned name"}, t.TempDir())
	for _, rename := range []bool{false, true} {
		api := codexHistoryFunc(func(_ context.Context, method string, params, result any) error {
			switch method {
			case "thread/list":
				result.(*codexHistoryPage).Data = []codexHistoryThread{{ID: firstResumeThread, Name: "pinned name"}}
			case "thread/read":
				chosen := result.(*struct{ Thread codexHistoryThread })
				chosen.Thread = codexHistoryThread{ID: firstResumeThread, Name: "pinned name"}
				if rename {
					chosen.Thread.Name = "renamed"
				}
			default:
				return fmt.Errorf("unexpected %s", method)
			}
			return nil
		})
		id, err := chooseCodexResumeThread(context.Background(), api, plan, t.TempDir(), strings.NewReader(""), io.Discard)
		if (err != nil) != rename || !rename && id != firstResumeThread {
			t.Fatalf("id=%s err=%v", id, err)
		}
	}
}

func TestCodexResumeRejectsConflictingPermissionsBeforeSelection(t *testing.T) {
	for _, args := range [][]string{
		{"--yolo", "resume", "--last", "-sread-only"},
		{"resume", "-a", "on-request", firstResumeThread, "--dangerously-bypass-approvals-and-sandbox"},
		{"--approve-for-me", "--yolo", "resume"},
	} {
		if p := PlanCodex(args, t.TempDir()); p.parseErr == nil {
			t.Errorf("expected conflicting resume permission error for %q", args)
		}
	}
}

func TestCodexResumeRejectsUnconfirmedPermissionReplyAndReleasesLease(t *testing.T) {
	for _, result := range []AcquireResult{
		{ResolvedSessionID: firstResumeThread},
		{ResolvedSessionID: secondResumeThread, ResumeFullAccessConfirmed: true},
	} {
		released := false
		result.Mode, result.LeaseID = string(LaunchManaged), "lease"
		l := CodexLauncher{
			Acquire: func(_ context.Context, p AcquirePayload) (AcquireResult, error) {
				if !p.ResumeFullAccess || p.SessionID != firstResumeThread {
					t.Fatalf("lost explicit request %+v", p)
				}
				return result, nil
			},
			Release: func(_ context.Context, r ReleasePayload) error { released = r.LeaseID == "lease"; return nil },
			Execute: func(ExecSpec) error { t.Fatal("unconfirmed permissions reached TUI"); return nil },
		}
		err := l.Run(context.Background(), []string{"--dangerously-bypass-approvals-and-sandbox", "resume", firstResumeThread}, t.TempDir())
		if err == nil || !released || !strings.Contains(err.Error(), "did not confirm") {
			t.Fatalf("err=%v released=%t", err, released)
		}
	}
}

func TestManagedCodexHomeRelativeToInvocationDirectory(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "account")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	want, _ := ResolveCodexHome(home, root)
	env, err := codexLauncherHomeEnvironment([]string{"CODEX_HOME=account", "HOME=" + t.TempDir()}, root)
	if err != nil || env[len(env)-1] != "CODEX_HOME="+want {
		t.Fatalf("env=%v err=%v", env, err)
	}
}
