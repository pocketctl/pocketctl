package session

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexManagedUsageUsesMatchingRolloutTurn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollout.jsonl")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	write := func(s string) {
		t.Helper()
		if _, err := f.WriteString(s); err != nil {
			t.Fatal(err)
		}
	}
	write("{\"type\":\"session_meta\",\"payload\":{\"id\":\"thread\"}}\n")
	write("{\"type\":\"turn_context\",\"payload\":{\"turn_id\":\"one\",\"model\":\"first\"}}\n")
	p := newCodexProjection(2)
	register := func(thread string) {
		p.ProjectResumedThread([]byte(fmt.Sprintf(`{"id":%q,"path":%q}`, thread, path)), thread, 0, "")
	}
	p.Project(codexNotification("thread/started", fmt.Sprintf(`{"thread":{"id":"thread","path":%q}}`, path)))
	seq := 0
	usage := func(thread, turn, want string) {
		t.Helper()
		seq++
		msg := codexNotification("thread/tokenUsage/updated", fmt.Sprintf(`{"threadId":%q,"turnId":%q,"tokenUsage":{"last":{"totalTokens":%d}}}`, thread, turn, seq))
		ev := p.Project(msg)
		if len(ev) != 1 || ev[0].UsageMeta.Model != want || ev[0].Model != "" || ev[0].Usage.TotalTokens != seq {
			t.Fatalf("usage %s/%s: %+v, want attribution %q", thread, turn, ev, want)
		}
		if len(p.Project(msg)) != 0 {
			t.Fatal("duplicate usage")
		}
	}
	usage("thread", "one", "first")
	write(fmt.Sprintf("{\"type\":\"response_item\",\"payload\":{\"text\":%q}}\n", strings.Repeat("x", 2<<20)))
	write(`{"type":"turn_context","payload":{"turn_id":"two","model":"second"}}`)
	usage("thread", "two", "")
	write("\n")
	usage("thread", "two", "second")
	usage("thread", "one", "first")
	usage("thread", "missing", "")
	write("{\"type\":\"turn_context\",\"payload\":{\"turn_id\":\"two\",\"model\":\"changed\"}}\n")
	usage("thread", "two", "")
	usage("thread", "one", "first")
	register("other")
	usage("other", "one", "")
	restored := newCodexProjection(3)
	p = restored
	register("thread")
	usage("thread", "one", "first")
	usage("thread", "two", "")
}

func usageRolloutFile(t *testing.T, home, dir, thread, records string) string {
	t.Helper()
	dir = filepath.Join(home, dir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-11-30T09-00-00-"+thread+".jsonl")
	meta := fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"cwd":"/repo","originator":"codex-tui","thread_source":"user"}}`, thread)
	if err := os.WriteFile(path, []byte(meta+"\n"+records), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func usageTurnRecord(turn, model string) string {
	return fmt.Sprintf(`{"type":"turn_context","payload":{"turn_id":%q,"model":%q}}`+"\n", turn, model)
}

func indexUsageRollout(t *testing.T, home, thread, path string) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(home, "state_5.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO threads VALUES (?, ?)", thread, path); err != nil {
		t.Fatal(err)
	}
}

func usageNotice(thread, turn string, total int) codexapp.Inbound {
	return codexNotification("thread/tokenUsage/updated", fmt.Sprintf(`{"threadId":%q,"turnId":%q,"tokenUsage":{"last":{"inputTokens":%d,"totalTokens":%d}}}`, thread, turn, total, total))
}

func startUsagePump(t *testing.T, coord *codexCoordinator) *fakeCodexRuntimeClient {
	t.Helper()
	client := newFakeCodexRuntimeClient()
	client.errs["thread/resume"] = context.DeadlineExceeded
	coord.runtime = &codexAppServerRuntime{Client: client}
	coord.generation = 17
	coord.startEventPumpLocked()
	t.Cleanup(func() {
		coord.mu.Lock()
		coord.stopEventPumpLocked()
		coord.mu.Unlock()
		coord.waitForBackgroundWork(nil)
	})
	return client
}

func nextUsage(t *testing.T, output chan protocol.DaemonEvent) protocol.DaemonEvent {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case event := <-output:
			if event.Usage != nil {
				return event
			}
		case <-timeout:
			t.Fatal("usage was lost")
		}
	}
}

func TestCodexCoordinatorUsageWithoutStartOrResumeUsesOriginatingHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	primary, origin := t.TempDir(), t.TempDir()
	t.Setenv("CODEX_HOME", primary)
	t.Setenv("POCKETCTL_CODEX_HOMES", origin)
	const thread = "01a22a82-ff38-7746-8956-b9ba54c0214e"
	for home, model := range map[string]string{primary: "other-account", origin: "original"} {
		path := usageRolloutFile(t, home, "sessions/imported", thread, usageTurnRecord("one", model)+usageTurnRecord("two", model+"-switched"))
		indexUsageRollout(t, home, thread, path)
	}
	output := make(chan protocol.DaemonEvent, 32)
	c := newCodexCoordinator(NewSessionManager(output))
	c.configureCodexHome(adapter.CodexHomeProfiles()[1])
	client := startUsagePump(t, c)
	for _, item := range []struct {
		turn, model string
		tokens      int
	}{{"two", "original-switched", 23}, {"one", "original", 11}} {
		n := usageNotice(thread, item.turn, item.tokens)
		client.events <- n
		client.events <- n
		event := nextUsage(t, output)
		if event.SourceTurnID != item.turn || event.Usage.TotalTokens != item.tokens || event.UsageMeta.Model != item.model {
			t.Fatalf("usage turn=%q tokens=%d model=%q, want %s/%d/%s", event.SourceTurnID, event.Usage.TotalTokens, event.UsageMeta.Model, item.turn, item.tokens, item.model)
		}
	}
}

func TestCodexCoordinatorUsageWaitsForLateRolloutBeforePublishingOnce(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	const thread = "01a22a82-ff38-7746-8956-b9ba54c0214e"
	path := usageRolloutFile(t, home, "sessions/imported", thread, "")
	indexUsageRollout(t, home, thread, path)
	output := make(chan protocol.DaemonEvent, 32)
	c := newVerifiedTestCodexCoordinator(NewSessionManager(output))
	c.configureCodexHome(adapter.CodexHomeProfiles()[0])
	client := startUsagePump(t, c)
	n := usageNotice(thread, "one", 37)
	client.events <- n
	// An unrelated live notification proves the first usage has been handled.
	client.events <- codexNotification("thread/name/updated", fmt.Sprintf(`{"threadId":%q,"threadName":"ready"}`, thread))
	timeout := time.After(5 * time.Second)
waitForTitle:
	for {
		select {
		case e := <-output:
			if e.Usage != nil {
				t.Fatalf("published usage ahead of pending turn evidence: %+v", e.UsageMeta)
			}
			if e.Title == "ready" {
				break waitForTitle
			}
		case <-timeout:
			t.Fatal("timeout waiting for later notification")
		}
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(usageTurnRecord("one", "flushed"))
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	client.events <- n
	client.events <- usageNotice(thread, "one", 42)
	event := nextUsage(t, output)
	if event.UsageMeta.Model != "flushed" || event.Usage.TotalTokens != 37 || event.EventID != "codex:17:usage:"+thread+":one:"+digest(n.Params) {
		t.Fatalf("delayed usage changed identity, counters or model: %+v, %+v", event, event.UsageMeta)
	}
	if e := nextUsage(t, output); e.Usage.TotalTokens != 42 {
		t.Fatal("a duplicate or out-of-order usage was published")
	}
}

func TestCodexManagedUsageForkHistoryRequiresChildBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, marker, want string
	}{
		{"child", `{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"child"}}`, "child-model"},
		{"parent-marker", `{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"parent"}}`, ""},
		{"wrong-ordinal", `{"type":"event_msg","payload":{"type":"task_started","thread_id":"child"}}` + "\n" + `{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"child"}}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "rollout.jsonl")
			data := `{"type":"session_meta","payload":{"id":"child","thread_source":"subagent","parent_thread_id":"parent","subagent_history_start_ordinal":4}}` + "\n" +
				usageTurnRecord("copied-before-parent-header", "parent-model") +
				`{"type":"session_meta","payload":{"id":"parent"}}` + "\n" +
				usageTurnRecord("child-turn", "parent-model") +
				tc.marker + "\n" +
				usageTurnRecord("child-turn", "child-model") +
				`{"type":"turn_context","payload":{"thread_id":"parent","turn_id":"foreign","model":"foreign-model"}}` + "\n"
			if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
				t.Fatal(err)
			}
			r := &codexUsageRollout{hint: path}
			for turn, want := range map[string]string{"copied-before-parent-header": "", "child-turn": tc.want, "foreign": ""} {
				if got := r.modelForTurn("", "child", turn); got != want {
					t.Errorf("model(%q)=%q, want %q", turn, got, want)
				}
			}
		})
	}
}

func TestCodexUsageScopedFallbackAndArchive(t *testing.T) {
	t.Setenv("CODEX_HOME", t.TempDir())
	home := adapter.CodexHomeProfiles()[0].Home
	const thread = "01a22a82-ff38-7746-8956-b9ba54c0214e"
	sec, ns := uuid.MustParse(thread).Time().UnixTime()
	day := time.Unix(sec, ns).UTC().AddDate(0, 0, 1).Format("2006/01/02")
	path := usageRolloutFile(t, home, filepath.Join("sessions", day), thread, usageTurnRecord("turn", "active"))
	r := &codexUsageRollout{}
	if got := r.modelForTurn(home, thread, "turn"); got != "active" {
		t.Fatalf("unindexed timezone-boundary rollout = %q", got)
	}
	external := usageRolloutFile(t, t.TempDir(), "sessions", thread, usageTurnRecord("turn", "other-home"))
	// A native path pointing out of this account, even through a symlink, is
	// never usable when its original account copy has disappeared.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, path); err != nil {
		t.Fatal(err)
	}
	indexUsageRollout(t, home, thread, path)
	r = &codexUsageRollout{hint: external}
	if got := r.modelForTurn(home, thread, "turn"); got != "" {
		t.Fatalf("cross-home symlink was trusted: %q", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	archive := usageRolloutFile(t, home, "archived_sessions", thread, usageTurnRecord("turn", "archived"))
	plain, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	writer, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	encoded := writer.EncodeAll(plain, nil)
	writer.Close()
	if err := os.WriteFile(archive+".zst", encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(archive); err != nil {
		t.Fatal(err)
	}
	r = &codexUsageRollout{}
	if got := r.modelForTurn(home, thread, "turn"); got != "archived" {
		t.Fatalf("unindexed compressed archive = %q", got)
	}
	if err := os.WriteFile(archive+".zst", encoded[:len(encoded)-2], 0o600); err != nil {
		t.Fatal(err)
	}
	if got := r.modelForTurn(home, thread, "turn"); got != "" {
		t.Fatalf("invalidated archive preserved stale model: %q", got)
	}
}

func TestCodexUsageAmbiguousCopiesAndMissBackoff(t *testing.T) {
	t.Setenv("CODEX_HOME", t.TempDir())
	home := adapter.CodexHomeProfiles()[0].Home
	const thread = "01a22a82-ff38-7746-8956-b9ba54c0214e"
	sec, ns := uuid.MustParse(thread).Time().UnixTime()
	day := time.Unix(sec, ns).UTC().Format("2006/01/02")
	usageRolloutFile(t, home, filepath.Join("sessions", day), thread, usageTurnRecord("turn", "active"))
	copy := usageRolloutFile(t, home, "archived_sessions", thread, usageTurnRecord("turn", "other"))
	r := &codexUsageRollout{}
	if got := r.modelForTurn(home, thread, "turn"); got != "" {
		t.Fatalf("ambiguous copies selected model %q", got)
	}
	if err := os.Remove(copy); err != nil {
		t.Fatal(err)
	}
	if got := r.modelForTurn(home, thread, "turn"); got != "" {
		t.Fatal("repeated the directory lookup before the retry interval")
	}
	r.nextLookup = time.Time{}
	if got := r.modelForTurn(home, thread, "turn"); got != "active" {
		t.Fatalf("could not rediscover the now unique rollout: %q", got)
	}
}

func TestCodexUsageGraceBoundAndReconnectDrainPreserveCounters(t *testing.T) {
	output := make(chan protocol.DaemonEvent, codexMaxPendingUsage+8)
	c := newVerifiedTestCodexCoordinator(NewSessionManager(output))
	p := newCodexProjection(1)
	p.usageHome = t.TempDir()
	for i := 1; i <= codexMaxPendingUsage+1; i++ {
		c.projectLive(p, usageNotice("missing", "turn", i))
		c.projectLive(p, usageNotice("missing", "turn", i))
	}
	if len(p.pendingUsage) != codexMaxPendingUsage {
		t.Fatalf("unresolved grace queue has %d entries", len(p.pendingUsage))
	}
	c.admissionGeneration = 2 // The replacement pump entered the new generation.
	c.flushPendingUsage(p, time.Now(), true)
	c.flushPendingUsage(p, time.Now().Add(3*time.Second), false)
	seen := map[int]bool{}
	for _, event := range drainEvents(output) {
		if event.Usage != nil {
			if event.UsageMeta.Model != "" || seen[event.Usage.TotalTokens] {
				t.Fatalf("unexpected attribution or duplicate: %+v", event)
			}
			seen[event.Usage.TotalTokens] = true
		}
	}
	if len(seen) != codexMaxPendingUsage+1 || len(p.pendingUsage) != 0 {
		t.Fatalf("missing counters after reconnect: published=%d, pending=%d", len(seen), len(p.pendingUsage))
	}
}

func TestCodexUsageLookupDoesNotLockOtherThreadProjection(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	c := newVerifiedTestCodexCoordinator(NewSessionManager(output))
	p := newCodexProjection(1)
	r := &codexUsageRollout{}
	p.usageRollouts["slow"] = r
	slow := usageNotice("slow", "one", 1)
	key := p.key("usage", "slow", "one", digest(slow.Params))
	r.mu.Lock()
	slowDone := make(chan struct{})
	go func() {
		c.projectLive(p, slow)
		close(slowDone)
	}()
	defer func() { r.mu.Unlock(); <-slowDone }()
	deadline := time.Now().Add(time.Second)
	for {
		if p.mu.TryLock() {
			_, started := p.seen[key]
			p.mu.Unlock()
			if started {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("usage resolution held the projector lock")
		}
		time.Sleep(time.Millisecond)
	}
	fastDone := make(chan struct{})
	go func() {
		c.projectLive(p, codexNotification("thread/name/updated", `{"threadId":"other","threadName":"updated"}`))
		close(fastDone)
	}()
	select {
	case <-fastDone:
	case <-time.After(time.Second):
		t.Fatal("usage resolution held the coordinator's publication lock")
	}
}
