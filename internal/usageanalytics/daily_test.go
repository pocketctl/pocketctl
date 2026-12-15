package usageanalytics

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func dailyEvent(revision int64, at, model string) protocol.DaemonEvent {
	return protocol.DaemonEvent{Type: "agent_text", SessionID: "session", Seq: revision,
		UsageMeta: Metadata("claude-code", "u", "native_request", at, model, "excludes_cache", revision),
		Usage:     &protocol.ContextUsage{InputTokens: int(revision) * 10, OutputTokens: 1, CacheRead: 4}}
}
func openTestDaily(t *testing.T, path string) *Daily {
	t.Helper()
	d, err := OpenDaily(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}
func TestDailyRevisionReplayAndLostAck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.sqlite")
	d := openTestDaily(t, path)
	id := d.StoreID
	a := dailyEvent(1, "2026-01-02T03:00:00+08:00", "first")
	b := dailyEvent(3, "2026-01-02T11:00:00Z", "second")
	if err := d.Record(9, []protocol.DaemonEvent{a, a}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(time.Second)
	raw, digest, err := d.Next(now)
	var s Snapshot
	if err != nil || json.Unmarshal(raw, &s) != nil || s.Revision != 1 || s.Cells[0].Day != "2026-01-01" || s.Cells[0].Total != 15 || bytes.Contains(raw, []byte("native_request")) {
		t.Fatalf("%s %v", raw, err)
	}
	d.Close()
	d = openTestDaily(t, path)
	retry, digest2, err := d.Next(now.Add(time.Minute))
	if err != nil || digest != digest2 || !bytes.Equal(raw, retry) || id != d.StoreID {
		t.Fatal("replay changed")
	}
	if err = d.Record(11, []protocol.DaemonEvent{b, a}); err != nil {
		t.Fatal(err)
	}
	if err = d.Ack(s.Session, s.Shard, s.Revision, digest); err != nil {
		t.Fatal(err)
	}
	raw, digest, err = d.Next(now.Add(2 * time.Minute))
	if err != nil || json.Unmarshal(raw, &s) != nil || s.Revision != 2 || s.Generation != 11 || len(s.Cells) != 1 || s.Cells[0].Day != "2026-01-02" || s.Cells[0].Model != "second" || s.Cells[0].Total != 35 {
		t.Fatalf("%s %v", raw, err)
	}
	if err = d.Ack(s.Session, s.Shard, s.Revision, digest); err != nil {
		t.Fatal(err)
	}
	if raw, _, err = d.Next(now.Add(time.Hour)); err != nil || len(raw) > 0 {
		t.Fatal("resent confirmed shard")
	}
	b.Usage.InputTokens++
	if err = d.Record(11, []protocol.DaemonEvent{b}); err != nil {
		t.Fatal(err)
	}
	var conflict int
	if err = d.db.QueryRow("SELECT conflict FROM shards").Scan(&conflict); err != nil || conflict != 1 {
		t.Fatal("conflict not quarantined")
	}
}
func TestDailyCorruptionNeverResets(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.sqlite")
	raw := []byte("damaged usage state")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if d, err := OpenDaily(path); err == nil {
		d.Close()
		t.Fatal("accepted damaged baseline")
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, raw) {
		t.Fatal("overwrote damaged state")
	}
}
func TestDailyNativeEvidence(t *testing.T) {
	e := dailyEvent(1, "2026-01-02T03:00:00Z", "")
	e.UsageMeta.Provider = "codex"
	e.UsageMeta.SourceUsageID = ""
	e.UsageMeta.RequestID = ""
	e.UsageMeta.InputSemantics = "includes_cache"
	e.Usage.TotalTokens = 11
	if key, _ := evidence(e); key != "" {
		t.Fatal("inferred missing Codex identity")
	}
	e.EventID = "jsonl:fixture:2:3"
	if key, v := evidence(e); key == "" || v.Mode != "delta" || v.Model != "" || v.Usage.InputTokens != 6 || v.Request != "" {
		t.Fatalf("codex %+v", v)
	}
	for _, provider := range []string{"zcode", "opencode"} {
		e.UsageMeta = Metadata(provider, "part", "", "2026-01-02T03:00:00Z", "", "unknown", 1)
		if key, v := evidence(e); key == "" || v.Quality != "reported_only" || v.Usage.InputTokens != 0 || v.Usage.TotalTokens != 11 {
			t.Fatalf("%s %+v", provider, v)
		}
		e.Usage.TotalTokens = 0
		if key, _ := evidence(e); key != "" {
			t.Fatal("guessed unknown cache semantics")
		}
		e.Usage.TotalTokens = 11
	}
}
func TestDailyCallsAndExplicitSkill(t *testing.T) {
	d := openTestDaily(t, filepath.Join(t.TempDir(), "usage.sqlite"))
	start := protocol.DaemonEvent{Type: "tool_call", Agent: "claude-code", SessionID: "s", Seq: 2, CallMeta: ClaudeCall("id", "Skill", "2026-01-01T00:00:01Z", "")}
	result := protocol.DaemonEvent{Type: "tool_result", Agent: "claude-code", SessionID: "s", Seq: 1, CallMeta: ClaudeCall("id", "", "2026-01-02T00:00:01Z", "success")}
	start.CallMeta.SkillKey = "only-confirmed"
	start.CallMeta.SkillName = "only-confirmed"
	start.CallMeta.EvidenceKind = "native_skill_execution"
	fake := protocol.DaemonEvent{Type: "tool_call", Agent: "claude-code", SessionID: "s", Seq: 3, CallMeta: ClaudeCall("id2", "Read", "2026-01-01T00:00:01Z", "")}
	fake.CallMeta.SkillKey = "ignored"
	fake.CallMeta.SkillName = "ignored"
	if err := d.Record(1, []protocol.DaemonEvent{result, start, result, start, fake}); err != nil {
		t.Fatal(err)
	}
	var success, skills, unknown int64
	now := time.Now().Add(time.Second)
	for {
		raw, _, err := d.Next(now)
		if err != nil {
			t.Fatal(err)
		}
		if raw == nil {
			break
		}
		var s Snapshot
		if err = json.Unmarshal(raw, &s); err != nil {
			t.Fatal(err)
		}
		for _, c := range s.Cells {
			if c.Day != "2026-01-01" || c.SkillKey == "ignored" {
				t.Fatalf("incorrect attribution %+v", c)
			}
			success += c.Success
			skills += c.Executions
			unknown += c.Unknown
		}
	}
	if success != 1 || skills != 1 || unknown != 1 {
		t.Fatalf("%d %d %d", success, skills, unknown)
	}
}

func TestDailyMissingObjectsNeverReusesIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.sqlite")
	d := openTestDaily(t, path)
	if err := d.Record(1, []protocol.DaemonEvent{dailyEvent(1, "2026-01-01T00:00:00Z", "test")}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.db.Exec("DROP TABLE objects"); err != nil {
		t.Fatal(err)
	}
	d.Close()
	for range 2 {
		if reopened, err := OpenDaily(path); err == nil {
			reopened.Close()
			t.Fatal("recreated missing evidence under the prior identity")
		}
	}
}

func TestDailyBadHeadCannotStarveHealthyShards(t *testing.T) {
	d := openTestDaily(t, filepath.Join(t.TempDir(), "usage.sqlite"))
	a := dailyEvent(1, "2026-01-01T00:00:00Z", "test")
	b := a
	b.SessionID = "healthy"
	if err := d.Record(1, []protocol.DaemonEvent{a, b}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.db.Exec("UPDATE objects SET body='invalid' WHERE session='session'; UPDATE shards SET due=1 WHERE session='session'"); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(time.Minute)
	if raw, _, err := d.Next(now); !errors.Is(err, ErrShardQuarantined) || raw != nil {
		t.Fatalf("bad head %v %s", err, raw)
	}
	var s Snapshot
	if raw, _, err := d.Next(now); err != nil || json.Unmarshal(raw, &s) != nil || s.Session != "healthy" {
		t.Fatalf("healthy shard starved %v %s", err, raw)
	}
	var n int
	if err := d.db.QueryRow("SELECT count(*) FROM objects JOIN shards USING(session,shard) WHERE session='session' AND conflict=1 AND due IS NULL AND acked=0").Scan(&n); err != nil || n != 1 {
		t.Fatal("quarantine evidence lost")
	}
}
