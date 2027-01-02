package workspacelite

import (
	"fmt"
	"testing"
)

func TestWorkspaceObservations(t *testing.T) {
	h, _, _ := fixedHost(t)
	b, c := versionPreview(t, h)
	ctx := t.Context()
	if x, err := b.Observations(ctx, "ws1"); err != nil || !x.Partial || len(x.Results) != 0 {
		t.Fatal(err, x)
	}
	for i := 0; i <= 5; i++ {
		if i > 0 {
			var err error
			c, err = b.Preview(ctx, Selection{"ws1", c.Snapshot, "api", "skill:version", fmt.Sprintf("r41-%d", i)})
			if err != nil {
				t.Fatal(err)
			}
		}
		if _, err := b.Confirm(ctx, c.Selection, c.Fingerprint()); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		x, err := b.Observations(ctx, "ws1")
		if err != nil || x.Partial || len(x.Results) != 2 {
			t.Fatal(err, x.Partial, len(x.Results), c.Skill.Mode)
		}
		seen := map[string]string{}
		for _, r := range x.Results {
			if r.Proof == nil || r.Proof.Tool != "passed" {
				t.Fatal("no verified receipt")
			}
			seen[r.Call.Repository] = r.Call.Request
		}
		if seen["web"] != "r4-c-request" || seen["api"] != "r41-5" {
			t.Fatal(seen)
		}
	}
}

// The older Web result is outside the scan. Re-reading must not resurrect
// it or lose the latest API receipt solely because the history is longer.
func TestObservationLimitKeepsCoveredRepository(t *testing.T) {
	h, _, _ := fixedHost(t)
	b, web := versionPreview(t, h)
	ctx := t.Context()
	if _, err := b.Confirm(ctx, web.Selection, web.Fingerprint()); err != nil {
		t.Fatal(err)
	}
	var last string
	for i := range observationLimit {
		last = fmt.Sprintf("limit-%d", i)
		c, err := b.Preview(ctx, Selection{"ws1", web.Snapshot, "api", "skill:version", last})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := b.Confirm(ctx, c.Selection, c.Fingerprint()); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		x, err := b.Observations(ctx, "ws1")
		if err != nil || !x.Truncated || !x.Partial || len(x.Results) != 1 {
			t.Fatal(err, x.Truncated, x.Partial, len(x.Results))
		}
		r := x.Results[0]
		if r.Call.Repository != "api" || r.Call.Request != last || r.Proof == nil || r.Proof.Tool != "passed" {
			t.Fatal("wrong latest receipt")
		}
	}
}
