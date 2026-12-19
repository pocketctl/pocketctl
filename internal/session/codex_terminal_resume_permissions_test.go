package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
)

func TestCodexResumeFullAccessRequiresSameThreadAndConfirmedNativeSettings(t *testing.T) {
	for _, tc := range []struct {
		name, approval, sandbox       string
		wrong, allow, update, success bool
	}{
		{"project existing permission", "never", "dangerFullAccess", false, false, false, true},
		{"existing permission", "never", "dangerFullAccess", false, false, false, true},
		{"blocked by daemon policy", "on-request", "workspaceWrite", false, false, false, false},
		{"wrong native thread", "never", "dangerFullAccess", true, true, false, false},
		{"missing native permissions", "", "", false, true, false, false},
		{"unconfirmed native update", "on-request", "workspaceWrite", false, true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b, rpc := lifecycleBackend(t)
			c := b.coord
			c.codexHome = t.TempDir()
			c.codexHomeID = "test"
			if tc.name == "project existing permission" {
				c.projectCwd = c.codexHome
			}
			b.sm.SetRemotePermissionPolicy(adapter.RemotePermissionPolicy{AllowDangerous: tc.allow})
			dir := filepath.Join(c.codexHome, "sessions")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "original.jsonl")
			if err := os.WriteFile(path, []byte("test history\n"), 0600); err != nil {
				t.Fatal(err)
			}
			thread := map[string]any{"id": "a", "cwd": c.codexHome, "path": path, "status": map[string]string{"type": "idle"}}
			rpc.results["thread/read"], _ = json.Marshal(map[string]any{"thread": thread})
			if tc.wrong {
				thread["id"] = "b"
			}
			rpc.results["thread/resume"], _ = json.Marshal(map[string]any{"thread": thread, "approvalPolicy": tc.approval, "sandbox": map[string]string{"type": tc.sandbox}})
			client, err := c.confirmTerminalResumeFullAccess(context.Background(), "a", 1)
			updated := false
			for _, call := range rpc.calls {
				if call.method == "thread/settings/update" {
					updated = true
				}
			}
			if (err == nil) != tc.success || (client != nil) != tc.success || tc.update != updated {
				t.Fatalf("err=%v updated=%t expected success %t", err, updated, tc.success)
			}
			if tc.name == "blocked by daemon policy" && !strings.Contains(err.Error(), "--allow-dangerous-remote-permissions") {
				t.Fatal(err)
			}
		})
	}
}
