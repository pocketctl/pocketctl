//go:build linux || darwin

package agentcontrol

import (
	"encoding/json"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTUIOwnershipRequiresMatchingThreadResponseOnSameConnection(t *testing.T) {
	for _, tc := range []struct {
		name, resume, method, request, ack, turn string
		want                                     bool
	}{
		{"new", "", "thread/start", `{}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", true},
		{"unrelated", "", "thread/start", `{}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "two", false},
		{"ephemeral", "", "thread/start", `{"ephemeral":true}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", false},
		{"instructions", "", "thread/start", `{"developerInstructions":"run skill"}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", false},
		{"failed", "", "thread/start", `{}`, `null`, "one", false},
		{"resume", "one", "thread/resume", `{"threadId":"one"}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", true},
		{"wrong response", "", "thread/resume", `{"threadId":"two"}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", false},
		{"wrong lease", "two", "thread/resume", `{"threadId":"one"}`, `{"thread":{"cwd":"/tmp","id":"one"}}`, "one", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owned := false
			factory := func() func(string, json.RawMessage) func(json.RawMessage) {
				return tuiConnectionRequests(tc.resume, func(_ string, _ json.RawMessage, cwd string) func(json.RawMessage) { owned = cwd != ""; return nil })
			}
			observe := factory()
			observe(tc.method, json.RawMessage(tc.request))(json.RawMessage(tc.ack))
			params, _ := json.Marshal(map[string]string{"threadId": tc.turn})
			observe("turn/start", params)
			if owned != tc.want {
				t.Fatalf("owned=%v, want %v", owned, tc.want)
			}
			factory()("turn/start", params)
			if owned {
				t.Fatal("new connection inherited ownership")
			}
		})
	}
}

func TestTUIBridgeURIEncodesLeaseAccountAndGenerationWithinUpstreamLength(t *testing.T) {
	const base = "unix:///private/tmp/home/app-0123456789ab-5.sock"
	uri := TUIBridgeURI(base, "lease")
	if len(uri) > len(base) || !strings.HasPrefix(uri, "unix:///private/tmp/home/t0123456789ab") {
		t.Fatalf("derived URI %q", uri)
	}
	if uri == TUIBridgeURI(base, "other") || uri == TUIBridgeURI(strings.Replace(base, "-5.", "-6.", 1), "lease") {
		t.Fatal("lease or generation collision")
	}
	legacy := "unix:///private/tmp/home/app-1.sock"
	if x := TUIBridgeURI(legacy, "lease"); x == "" || len(x) > len(legacy) {
		t.Fatalf("legacy URI %q", x)
	}
}

func TestTUIReconnectRevokesOldOwnershipBeforeConflictingReplies(t *testing.T) {
	var owned bool
	fenced := 0
	observer := tuiConnectionRequests("", func(method string, params json.RawMessage, cwd string) func(json.RawMessage) {
		if method == "thread/resume" && cwd == "" {
			fenced++
		}
		if method == "turn/start" {
			owned = cwd != ""
		}
		return nil
	})
	ack := json.RawMessage(`{"thread":{"id":"t","cwd":"/tmp"}}`)
	target := json.RawMessage(`{"threadId":"t"}`)
	observer("thread/start", json.RawMessage(`{}`))(ack)
	a := observer("thread/resume", target)
	b := observer("thread/resume", json.RawMessage(`{"threadId":"t","developerInstructions":"override"}`))
	observer("turn/start", target)
	if owned || fenced != 2 {
		t.Fatalf("owned=%v fenced=%d", owned, fenced)
	}
	b(nil)
	a(ack)
	observer("turn/start", target)
	if owned {
		t.Fatal("overlapping resumption restored ownership")
	}
	observer("thread/resume", target)(ack)
	observer("turn/start", target)
	if !owned {
		t.Fatal("clean subsequent native resume lost ownership")
	}
}

func TestTUIObservationEpochFencesOverlappingLossAcrossLaunchers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app-1.sock")
	uri := "unix://" + path
	before, ok := TUIObservationEpoch(uri)
	if !ok {
		t.Fatal("cannot establish initial epoch")
	}
	a, b := beginTUIObservationLoss(uri), beginTUIObservationLoss(uri)
	if _, ok = TUIObservationEpoch(uri); ok {
		t.Fatal("live gap trusted")
	}
	a()
	if _, ok = TUIObservationEpoch(uri); ok {
		t.Fatal("overlapping gap trusted")
	}
	b()
	after, ok := TUIObservationEpoch(uri)
	if !ok || before == after {
		t.Fatal("prior receipt survived opaque window")
	}
	if info, err := os.Stat(path + ".tui-epoch"); err != nil || info.Size() != 16 || info.Mode().Perm() != 0600 {
		t.Fatalf("epoch file %v %v", info, err)
	}
	if err := os.WriteFile(path+".tui-epoch", []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok = TUIObservationEpoch(uri); ok {
		t.Fatal("torn epoch trusted")
	}
}

func TestTUIObservationLossCannotRestorePendingConnectionOwnership(t *testing.T) {
	var owned bool
	var losses int
	receiver := tuiConnectionRequests("", func(method string, _ json.RawMessage, cwd string) func(json.RawMessage) {
		if method == codexapp.TUIObservationLost {
			losses++
		}
		if method == "turn/start" {
			owned = cwd != ""
		}
		return nil
	})
	ack := json.RawMessage(`{"thread":{"id":"t","cwd":"/tmp"}}`)
	target := json.RawMessage(`{"threadId":"t"}`)
	pending := receiver("thread/start", json.RawMessage(`{}`))
	receiver(codexapp.TUIObservationLost, json.RawMessage(`{}`))
	pending(ack)
	receiver("turn/start", target)
	if losses != 1 || owned {
		t.Fatalf("losses=%d owned=%v", losses, owned)
	}
}
