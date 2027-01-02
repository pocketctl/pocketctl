package workspacelite

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func previewTest(t *testing.T, s Service, req string) Call {
	t.Helper()
	snap, e := s.Resolve.Check(t.Context(), "u", "ws1")
	if e != nil {
		t.Fatal(e)
	}
	c, e := s.Preview(t.Context(), "u", Selection{"ws1", snap.Token, "api", "skill:qa", req})
	if e != nil {
		t.Fatal(e)
	}
	return c
}
func sendTest(t *testing.T, s Service, c Call) Result {
	t.Helper()
	r, e := s.Confirm(t.Context(), "u", c.Selection, c.Fingerprint())
	if e != nil {
		t.Fatal(e)
	}
	return r
}
func terminalProof(_ context.Context, c Call) (Proof, error) {
	p := evidence(c)
	p.Action = c.Fingerprint()
	p.Final = true
	p.CheckedAt = time.Now().UTC().Format(time.RFC3339Nano)
	p.CallID = "tool-" + c.Request
	p.Report = "report-" + c.Request
	p.Platform = "passed"
	p.Tool = "passed"
	p.Running = "qa-" + c.Target.Commit
	return p, nil
}
func TestConsecutiveVersions(t *testing.T) {
	g, s, _ := pilot(t)
	s.Observe = terminalProof
	count := 0
	s.Dispatch = func(context.Context, Call) error { count++; return nil }
	ctx := t.Context()
	first := previewTest(t, s, "first")
	sendTest(t, s, first)
	r, e := s.Read(ctx, "u", "ws1", "first")
	if e != nil || r.Settlement == nil || r.Settlement.Outcome != "passed" {
		t.Fatal(e, r)
	}
	if again := sendTest(t, s, first); again.Settlement == nil || count != 1 {
		t.Fatal(again)
	}
	advance(t, g.Repos[0].Path, "second")
	next := previewTest(t, s, "second")
	if first.Target.Commit == next.Target.Commit {
		t.Fatal("unchanged SHA")
	}
	sendTest(t, s, next)
	s.Observe = func(ctx context.Context, c Call) (Proof, error) {
		p, _ := terminalProof(ctx, c)
		p.Platform = "failed"
		p.Running = ""
		return p, nil
	}
	r, e = s.Read(ctx, "u", "ws1", "second")
	if e != nil || r.Settlement == nil || r.Settlement.Outcome != "failed" || count != 2 {
		t.Fatal(e, r)
	}
	if old := sendTest(t, s, first); old.Verification != "stale" || count != 2 {
		t.Fatal(old)
	}
}

func TestConcurrentReservation(t *testing.T) {
	_, s, _ := pilot(t)
	ctx := t.Context()
	c := previewTest(t, s, "same")
	var sent atomic.Int32
	s.Dispatch = func(context.Context, Call) error { sent.Add(1); return errors.New("lost") }
	var wg sync.WaitGroup
	for _, req := range []string{"same", "same", "other", "third"} {
		copy := c
		copy.Request = req
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, e := s.Confirm(ctx, "u", copy.Selection, copy.Fingerprint())
			if e != duplicate && (e != nil || r.Stage != "result_unknown") {
				t.Errorf("unexpected %v %v", r, e)
			}
		}()
	}
	wg.Wait()
	ids, e := s.History(ctx, "u", "ws1")
	if sent.Load() != 1 || e != nil || len(ids) != 1 {
		t.Fatal(sent.Load(), ids, e)
	}
}

func TestCrashAndReconciliation(t *testing.T) {
	g, s, _ := pilot(t)
	ctx := t.Context()
	c := previewTest(t, s, "crash")
	j, e := s.open(g.Root)
	if e != nil {
		t.Fatal(e)
	}
	// A failed journal transaction must leave no exclusive slot.
	if _, e = j.Exec("CREATE TRIGGER fail BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT,'disk error'); END"); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Confirm(ctx, "u", c.Selection, c.Fingerprint()); e == nil {
		t.Fatal("write unexpectedly succeeded")
	}
	if _, e = j.Exec("DROP TRIGGER fail"); e != nil {
		t.Fatal(e)
	}
	c.Created = time.Now().UTC()
	won, e := j.claim(ctx, "u", c)
	if !won || e != nil {
		t.Fatal(e)
	}
	j.Close() // simulate termination after committing the reservation, before a receipt
	restarted := Service{Resolve: s.Resolve, Catalog: s.Catalog, Journal: s.Journal, Dispatch: func(context.Context, Call) error { t.Fatal("redelivery"); return nil }}
	if got := sendTest(t, restarted, c); got.Stage != "result_unknown" {
		t.Fatal(got)
	}
	next := c
	next.Request = "new"
	blocked := func() {
		if _, e := restarted.Confirm(ctx, "u", next.Selection, next.Fingerprint()); e != duplicate {
			t.Fatal(e)
		}
	}
	blocked()
	restarted.Recheck = func(ctx context.Context, c Call) (Proof, error) {
		p := evidence(c)
		p.Action = c.Fingerprint()
		p.CheckedAt = time.Now().UTC().Format(time.RFC3339Nano)
		p.Report = "cancel-1"
		p.Platform = "not_executed"
		p.Final = true
		p.Fenced = true
		return p, nil
	}
	check := func() (Result, error) {
		return restarted.Reconcile(ctx, "u", "ws1", "crash", "executor cancellation confirmed")
	}
	if _, e := check(); e != ErrDenied {
		t.Fatal(e)
	}
	g.CanReconcile = true
	if _, e := restarted.Reconcile(ctx, "u", "ws1", "crash", " "); e != ErrDenied {
		t.Fatal(e)
	}
	g.Read = false
	if _, e := check(); e != ErrDenied {
		t.Fatal(e)
	}
	g.Read = true
	good := restarted.Recheck
	restarted.Recheck = func(ctx context.Context, c Call) (Proof, error) {
		p, _ := good(ctx, c)
		p.Fenced = false
		return p, nil
	}
	if got, e := check(); e != nil || got.Settlement != nil {
		t.Fatal(got, e)
	}
	blocked()
	restarted.Recheck = good
	if got, e := check(); e != nil || got.Stage != "not_executed" {
		t.Fatal(got, e)
	}
	got, e := s.Read(ctx, "u", "ws1", "crash")
	if e != nil || got.Settlement == nil || got.Settlement.Actor != "u" || got.Settlement.Reason == "" || got.Settlement.Evidence.Report != "cancel-1" {
		t.Fatal(e, got)
	}
	sendTest(t, s, next)
}

func TestStaleAndConflictingGuard(t *testing.T) {
	g, s, _ := pilot(t)
	ctx := t.Context()
	c := previewTest(t, s, "original")
	sendTest(t, s, c)
	s.Observe = func(ctx context.Context, c Call) (Proof, error) {
		p, _ := terminalProof(ctx, c)
		p.Conflict = true
		return p, nil
	}
	if r, e := s.Read(ctx, "u", "ws1", c.Request); e != nil || r.Settlement != nil {
		t.Fatal(e, r)
	}
	s.Observe = terminalProof
	if r, e := s.Read(ctx, "u", "ws1", c.Request); e != nil || r.Verification != "conflict" || r.Settlement != nil {
		t.Fatal(e, r)
	}
	g.Host = "changed"
	if _, e := s.Read(ctx, "u", "ws1", c.Request); e != ErrDenied {
		t.Fatal(e)
	}
	g.Host = g.Daemon
	advance(t, g.Repos[0].Path, "new-sha")
	if r, e := s.Read(ctx, "u", "ws1", c.Request); e != nil || r.Verification != "stale" {
		t.Fatal(e, r)
	}
	next := previewTest(t, s, "different")
	if _, e := s.Confirm(ctx, "u", next.Selection, next.Fingerprint()); e != duplicate {
		t.Fatal(e)
	}
}
