package workspacelite

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Normalize private paths, local directory handles and clocks. The Git SHAs,
// observed branches and before/after read results come from the real fixture.
func sampleSnapshot(s Snapshot, at time.Time) Snapshot {
	s.Root = "/pilot/R4-local"
	for i, r := range s.Repos {
		s.Repos[i].Path = s.Root + "/" + r.ID
		s.Versions[i].Path = s.Repos[i].Path
		s.Versions[i].CheckedAt = at.Format(time.RFC3339)
		s.Versions[i].DirectoryID = digest(s.Repos[i].Path)
	}
	s.Checked = at
	s.Token = s.fingerprint()
	return s
}
func TestSerializedContract(t *testing.T) {
	h, a, rt, _ := hostPilot(t)
	h.Daemon = "r4-e"
	h.Test = nil
	a.Owner = "1"
	a.Row = "4"
	a.Daemon = h.Daemon
	a.Session = "sample-main"
	a.ID = "two-repos"
	a.Requirement = "R4-local"
	a.Environment = "local"
	a.Revision = "r4-g1"
	rt.info.SessionID = a.Session
	h.Runtime = immutableRuntime{rt}
	h.Access = func(context.Context) (string, []Access, error) { return "1", []Access{*a}, nil }
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	live, e := b.Check(ctx, a.ID)
	if e != nil {
		t.Fatal(e)
	}
	fixed := time.Date(2026, 12, 30, 2, 0, 0, 0, time.UTC)
	c, e := b.Preview(ctx, Selection{a.ID, live.Token, "api", "skill:ci", "r4-c-query"})
	if e != nil {
		t.Fatal(e)
	}
	if _, e = b.Confirm(ctx, c.Selection, c.Fingerprint()); e != nil {
		t.Fatal(e)
	}
	r, e := b.Read(ctx, a.ID, c.Request)
	if e != nil || r.Proof == nil || r.Proof.Platform != "failed" || r.Proof.Tool != "passed" || r.Stage != "platform" {
		t.Fatal(r, e)
	}
	s := sampleSnapshot(live, fixed)
	r.Call.Target = s.Versions[0]
	r.Call.Snapshot = s.Token
	r.Call.Created = fixed.Add(time.Second)
	r.Proof.Action = r.Call.Fingerprint()
	r.Proof.CheckedAt = fixed.Add(2 * time.Second).Format(time.RFC3339)
	advance(t, a.Repos[0].Path, "r4-c-revision")
	changed, e := b.Check(ctx, a.ID)
	if e != nil {
		t.Fatal(e)
	}
	stale, e := b.Read(ctx, a.ID, c.Request)
	if e != nil || stale.Verification != "stale" || stale.Proof != nil {
		t.Fatal(stale, e)
	}
	stale.Call = r.Call
	missing := r
	missing.Stage = "returned"
	missing.Source = "tool_event"
	missing.Verification = "unverified"
	p := *r.Proof
	p.Platform = ""
	p.CheckID = ""
	p.CheckedAt = ""
	p.Final = false
	p.Maven = ""
	p.Report = ""
	p.Pipeline = ""
	missing.Proof = &p
	sample := map[string]any{
		"userId": 1, "snapshot": s, "result": r,
		"current":      map[string]string{"pipeline_id": "pipeline-42", "report_id": "report-42", "check_id": "unit"},
		"after_change": map[string]any{"snapshot": sampleSnapshot(changed, fixed.Add(3*time.Second)), "result": stale},
		"cases":        map[string]Result{"pipeline_failed": r, "stale": stale, "missing_evidence": missing, "unknown": {Call: r.Call, Stage: "result_unknown", Source: "request", Verification: "unverified"}},
	}
	raw, e := json.MarshalIndent(sample, "", "  ")
	if e != nil || bytes.Contains(raw, []byte(a.Root)) {
		t.Fatal("unsafe fixture")
	}
	raw = append(raw, '\n')
	if dir := os.Getenv("PCTL_WORKSPACE_SAMPLE_DIR"); dir != "" {
		if e = os.WriteFile(filepath.Join(dir, "round4.json"), raw, 0600); e != nil {
			t.Fatal(e)
		}
		return
	}
	golden, e := os.ReadFile("testdata/round4.json")
	if e != nil || !bytes.Equal(golden, raw) {
		t.Fatalf("wire sample differs: %v", e)
	}
}
