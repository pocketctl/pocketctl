package workspacelite

import (
	"context"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"testing"
	"time"
)

// E R3.1 pilot sessions have immutable permission configuration even when idle.
type immutableRuntime struct{ *managedFixture }

func (r immutableRuntime) GetPermissionMeta(string) (*protocol.PermissionConfig, bool, []string, bool) {
	return &r.permission, false, nil, true
}
func TestImmutableIdleQuery(t *testing.T) {
	h, _, rt, tools := hostPilot(t)
	rt.permission.ApprovalPolicy = "on-request"
	h.Runtime = immutableRuntime{rt}
	h.Test = nil
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	skills, e := b.Skills(ctx, "ws1")
	if e != nil || len(skills) != 1 || skills[0].Mode != "query" {
		t.Fatalf("idle immutable query unavailable: %v %v", skills, e)
	}
	snap, e := b.Check(ctx, "ws1")
	if e != nil {
		t.Fatal(e)
	}
	q := Selection{"ws1", snap.Token, "api", skills[0].ID, "immutable"}
	c, e := b.Preview(ctx, q)
	if e != nil {
		t.Fatal(e)
	}
	for _, status := range []string{protocol.StatusRunning, protocol.StatusWaitingApproval} {
		rt.info.Status = status
		if _, e = b.Confirm(ctx, q, c.Fingerprint()); e != unavailable {
			t.Fatal(status, e)
		}
	}
	rt.info.Status = protocol.StatusIdle
	r, e := b.Confirm(ctx, q, c.Fingerprint())
	if e != nil || r.Stage != "requested" {
		t.Fatal(r, e)
	}
	p, e := tools.read(c, "returned")
	if e != nil || p.Tool != "passed" {
		t.Fatal(p, e)
	}
	rt.info.Status = protocol.StatusWaitingApproval
	if got, e := b.Read(ctx, "ws1", q.Request); e != nil || got.Stage != "platform" {
		t.Fatal(got, e)
	}
}

type busyAfterCatalog struct {
	immutableRuntime
	busy bool
}

func (r *busyAfterCatalog) CodexInvocations(ctx context.Context, id string) ([]protocol.CommandItem, error) {
	items, e := r.localCatalog.CodexInvocations(ctx, id)
	if r.busy {
		r.info.Status = protocol.StatusRunning
	}
	return items, e
}

func TestBusyAtLastCheck(t *testing.T) {
	h, _, rt, tools := hostPilot(t)
	runtime := &busyAfterCatalog{immutableRuntime{rt}, false}
	h.Runtime = runtime
	h.Test = nil
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	snap, e := b.Check(ctx, "ws1")
	if e != nil {
		t.Fatal(e)
	}
	c, e := b.Preview(ctx, Selection{"ws1", snap.Token, "api", "skill:ci", "busy"})
	if e != nil {
		t.Fatal(e)
	}
	runtime.busy = true
	c.Created = time.Now().UTC()
	if e = b.dispatch(ctx, c); e == nil {
		t.Fatal("busy runtime received a turn")
	}
	if _, e = tools.read(c, "received"); e == nil {
		t.Fatal("unexpected receipt")
	}
}
