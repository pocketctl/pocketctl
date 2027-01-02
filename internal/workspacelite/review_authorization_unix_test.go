//go:build darwin || linux

package workspacelite

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestReviewOldMACWithoutRelay(t *testing.T) {
	g, p, _ := reviewTestGate(t, true)
	g.Authorize = nil
	if e := g.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrDenied {
		t.Fatal("signature alone", e)
	}
	g.Authorize = func(context.Context, ReviewPermit, string) bool { return false }
	g.Disconnect = nil
	if e := g.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrDenied {
		t.Fatal("no connection", e)
	}
	g.Disconnect = make(chan struct{})
	if e := g.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrDenied {
		t.Fatal("Relay-only revoke", e)
	}
	if e := g.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrReviewUsed {
		t.Fatal("reopened", e)
	}
}

func TestReviewFinalAuthorization(t *testing.T) {
	for _, scenario := range []string{"normal", "relay-revoked", "host-revoked", "host-replaced", "source-reconnected", "target-reconnected", "lost-reply", "disconnect", "cancel", "late-response", "occupied", "role-changed"} {
		t.Run(scenario, func(t *testing.T) {
			g, p, s := reviewTestGate(t, true)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			done := make(chan struct{})
			g.Disconnect = done
			checks := 0
			g.Authorize = func(c context.Context, got ReviewPermit, nonce string) bool {
				checks++
				deadline, ok := c.Deadline()
				files, err := os.ReadDir(g.Journal)
				if err != nil || len(files) != 2 || !ok || deadline.After(time.UnixMilli(p.Expires)) || got != p || len(nonce) != 64 || !fullSHA.MatchString(nonce) {
					t.Fatal("challenge was not fenced")
				}
				switch scenario {
				case "relay-revoked", "lost-reply":
					return false
				case "host-revoked":
					s.Dispatch = false
				case "host-replaced":
					s.Target.Generation = "next"
				case "source-reconnected":
					s.Source.Connection = "new"
				case "target-reconnected":
					s.Target.Connection = "new"
				case "disconnect":
					close(done)
					select {
					case <-c.Done():
					case <-time.After(time.Second):
						t.Fatal("disconnect did not cancel challenge")
					}
				case "late-response":
					close(done)
				case "cancel":
					cancel()
				case "occupied":
					s.Empty = false
				case "role-changed":
					s.ReadOnly = false
				}
				return true
			}
			err := g.ConsumeRemote(ctx, p, material, sampleAllowed)
			if checks != 1 || (scenario == "normal" && err != nil) || (scenario != "normal" && err != ErrDenied) {
				t.Fatal(checks, err)
			}
			s.Dispatch, s.Empty, s.ReadOnly = true, true, true
			s.Source, s.Target = p.Source, p.Target
			g.Disconnect = make(chan struct{})
			if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrReviewUsed || checks != 1 {
				t.Fatal("same-number replay")
			}
			p.RequestID = "r52-next"
			if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrReviewUsed || checks != 1 {
				t.Fatal("reserved target reused")
			}
		})
	}
}

func TestReviewDisconnectedBeforeClaim(t *testing.T) {
	g, p, _ := reviewTestGate(t, true)
	done := make(chan struct{})
	close(done)
	g.Disconnect = done
	g.Authorize = func(context.Context, ReviewPermit, string) bool { t.Fatal("stale link challenged"); return false }
	if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrDenied {
		t.Fatal("closed connection")
	}
	entries, e := os.ReadDir(g.Journal)
	if e != nil || len(entries) != 0 {
		t.Fatal("premature reservation")
	}
}
