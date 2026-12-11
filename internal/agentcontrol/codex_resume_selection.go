package agentcontrol

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/codexapp"
)

var errCodexPickerCanceled = errors.New("Codex session selection canceled")

type codexHistoryThread struct {
	ID, Name, Preview, CWD, Path string
	UpdatedAt                    int64
}

func (t codexHistoryThread) label() string {
	if name := strings.TrimSpace(t.Name); name != "" {
		return name
	}
	return strings.TrimSpace(t.Preview)
}

// Thread names, previews and directory names may contain terminal control bytes.
func codexPickerText(s string) string {
	out := make([]rune, 0, 100)
	for _, r := range s {
		if len(out) == 100 {
			return string(out) + "…"
		}
		if !unicode.IsPrint(r) {
			r = ' '
		}
		out = append(out, r)
	}
	return string(out)
}

type codexHistoryPage struct {
	Data       []codexHistoryThread
	NextCursor string
}

type codexHistoryRPC interface {
	Call(context.Context, string, any, any) error
}

func (l CodexLauncher) resolveResumeSelection(ctx context.Context, plan CodexLaunchPlan, env []string, homeID string) (string, error) {
	binary, err := l.ResolveBinary()
	if err != nil {
		return "", err
	}
	// The managed runtime's history belongs to the selected home. Profile,
	// model and sandbox options are forwarded unchanged to the actual TUI.
	cmd := exec.CommandContext(ctx, binary, "app-server", "--listen", "stdio://")
	cmd.Dir = plan.CWD
	cmd.Env = setEnv(codexCLIEnvironment(env), "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED", "1")
	r, w, err := os.Pipe()
	if err != nil {
		return "", err
	}
	defer r.Close()
	defer w.Close()
	cmd.Stdin = r
	out, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	defer out.Close()
	if err := cmd.Start(); err != nil {
		return "", err
	}
	_ = r.Close()
	client := codexapp.NewStdioClient(out, w)
	defer func() {
		_ = client.Close()
		timer := time.AfterFunc(time.Second, func() { _ = cmd.Process.Kill() })
		_ = cmd.Wait()
		timer.Stop()
	}()

	queryCtx, cancel := context.WithTimeout(ctx, codexAcquireTimeout)
	var hello struct{ CodexHome string }
	err = client.Initialize(queryCtx, map[string]any{
		"clientInfo":   map[string]string{"name": "pocketctl", "version": "0.3"},
		"capabilities": map[string]bool{"experimentalApi": true},
	}, &hello)
	cancel()
	if err != nil {
		return "", fmt.Errorf("initialize Codex history reader: %w", err)
	}
	if !filepath.IsAbs(hello.CodexHome) {
		return "", errors.New("Codex history reader did not identify its CODEX_HOME")
	}
	home, err := ResolveCodexHome(hello.CodexHome, "")
	if err != nil || CodexHomeID(home) != homeID {
		return "", errors.New("Codex history reader belongs to a different CODEX_HOME")
	}
	return chooseCodexResumeThread(ctx, client, plan, home, l.Stdin, l.Stderr)
}

func chooseCodexResumeThread(ctx context.Context, client codexHistoryRPC, plan CodexLaunchPlan, home string, input io.Reader, output io.Writer) (string, error) {
	sel := plan.selection
	// Match the native resume catalog: newest update first, all providers,
	// the current account, and user-facing interactive sources by default.
	sources := []string{"cli", "vscode"}
	if sel.includeNonInteractive {
		sources = append(sources, "exec", "appServer")
	}
	params := map[string]any{
		"sortKey": "updated_at", "modelProviders": []string{}, "sourceKinds": sources,
		"currentAccountOnly": true, "archived": false, "limit": 25,
	}
	cwd := filepath.Clean(sel.cwd)
	if resolved, err := filepath.EvalSymlinks(cwd); err == nil {
		cwd = resolved
	}
	if !sel.all {
		params["cwd"] = cwd
	}
	if sel.lastFlag >= 0 {
		params["limit"] = 1
		params["useStateDbOnly"] = true
	}
	if sel.nameArg >= 0 {
		// Names are global within the account. Page in immutable order to
		// verify uniqueness before sending any ownership request to the daemon.
		delete(params, "cwd")
		params["sortKey"], params["limit"] = "created_at", 100
	}
	scanner := bufio.NewScanner(input)
	seen := make(map[string]bool)
	match := ""
	for {
		var page codexHistoryPage
		query, cancel := context.WithTimeout(ctx, codexAcquireTimeout)
		err := client.Call(query, "thread/list", params, &page)
		cancel()
		// The native --last path first uses the state DB, then lets the
		// store reconcile missing or stale rollout metadata once.
		if sel.lastFlag >= 0 && params["useStateDbOnly"] == true && (err != nil || len(page.Data) == 0 || missingCodexRollout(page.Data[0].Path)) {
			params["useStateDbOnly"] = false
			continue
		}
		if err != nil {
			return "", fmt.Errorf("list Codex sessions: %w", err)
		}
		for _, t := range page.Data {
			if !sel.all && sel.nameArg < 0 && t.CWD != "" && !sameCodexPickerDirectory(t.CWD, cwd) {
				return "", errors.New("Codex history returned a thread outside the requested working directory")
			}
			if t.Path != "" && !codexPickerPathInHome(home, t.Path) {
				return "", errors.New("Codex history returned a rollout outside the selected CODEX_HOME")
			}
			if id, err := uuid.Parse(t.ID); err != nil || id.String() != t.ID {
				return "", errors.New("Codex history returned an invalid thread ID")
			}
			if sel.nameArg >= 0 && t.label() == plan.SessionID {
				if match != "" && match != t.ID {
					return "", errors.New("multiple Codex sessions share this name; supply a session UUID")
				}
				match = t.ID
			}
		}
		if sel.nameArg < 0 && len(page.Data) != 0 {
			if sel.lastFlag >= 0 {
				if missingCodexRollout(page.Data[0].Path) {
					return "", errors.New("the latest Codex session history is missing")
				}
				return page.Data[0].ID, nil
			}
			index, err := chooseCodexHistoryPage(scanner, output, page, sel.all)
			if err != nil {
				return "", err
			}
			if index >= 0 {
				return page.Data[index].ID, nil
			}
		}
		if page.NextCursor == "" {
			break
		}
		if seen[page.NextCursor] {
			return "", errors.New("Codex history returned a repeated page cursor")
		}
		seen[page.NextCursor] = true
		params["cursor"] = page.NextCursor
	}
	if match != "" {
		var current struct{ Thread codexHistoryThread }
		query, cancel := context.WithTimeout(ctx, codexAcquireTimeout)
		defer cancel()
		if err := client.Call(query, "thread/read", map[string]any{"threadId": match, "includeTurns": false}, &current); err != nil {
			return "", fmt.Errorf("verify named Codex session: %w", err)
		}
		if current.Thread.ID != match || current.Thread.label() != plan.SessionID {
			return "", errors.New("Codex session name changed; select the session again")
		}
		return match, nil
	}
	return "", errors.New("no matching Codex sessions in this account and directory")
}

func sameCodexPickerDirectory(actual, expected string) bool {
	if filepath.Clean(actual) == expected {
		return true
	}
	resolved, err := filepath.EvalSymlinks(actual)
	return err == nil && resolved == expected
}

func codexPickerPathInHome(home, path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	root := filepath.Join(home, "sessions")
	if actual, err := filepath.EvalSymlinks(root); err == nil {
		root = actual
	}
	if actual, err := filepath.EvalSymlinks(path); err == nil {
		path = actual
	}
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != "." && filepath.IsLocal(rel)
}

func missingCodexRollout(path string) bool {
	// Native paginated storage may not expose a rollout path.
	if path == "" {
		return false
	}
	if _, err := os.Stat(path); err == nil {
		return false
	}
	_, err := os.Stat(path + ".zst")
	return err != nil
}

func chooseCodexHistoryPage(input *bufio.Scanner, output io.Writer, page codexHistoryPage, all bool) (int, error) {
	for i, t := range page.Data {
		dir := ""
		if all {
			dir = "  " + codexPickerText(t.CWD)
		}
		fmt.Fprintf(output, "%2d  %s  %s  %s%s\n", i+1, time.Unix(t.UpdatedAt, 0).Local().Format("2006-01-02 15:04"), t.ID, codexPickerText(t.label()), dir)
	}
	for {
		if page.NextCursor != "" {
			fmt.Fprint(output, "Resume session [number, n for more, q to cancel]: ")
		} else {
			fmt.Fprint(output, "Resume session [number, q to cancel]: ")
		}
		if !input.Scan() {
			if err := input.Err(); err != nil {
				return -1, err
			}
			return -1, errCodexPickerCanceled
		}
		answer := strings.TrimSpace(input.Text())
		switch {
		case answer == "" || answer == "q":
			return -1, errCodexPickerCanceled
		case answer == "n" && page.NextCursor != "":
			return -1, nil
		}
		if i, err := strconv.Atoi(answer); err == nil && i > 0 && i <= len(page.Data) {
			return i - 1, nil
		}
	}
}
