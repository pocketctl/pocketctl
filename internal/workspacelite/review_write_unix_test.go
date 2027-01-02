//go:build darwin || linux

package workspacelite

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
)

// The first Done lookup by the stdio writer evaluates the select that
// waits for its write lock. Signal that point without relying on sleeps.
type queuedReview struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func (q *queuedReview) Done() <-chan struct{} {
	q.once.Do(func() { close(q.waiting) })
	return q.Context.Done()
}

type reviewOutput struct {
	net.Conn
	calls atomic.Int32
}

func (o *reviewOutput) Write(b []byte) (int, error) {
	o.calls.Add(1)
	return o.Conn.Write(b)
}

func reviewPipe(t *testing.T) (*codexapp.Client, *reviewOutput, net.Conn) {
	t.Helper()
	a, b := net.Pipe()
	out := &reviewOutput{Conn: a}
	c := codexapp.NewStdioClient(a, out)
	t.Cleanup(func() { b.Close(); c.Close() })
	return c, out, b
}

func writeReview(ctx, write context.Context, c *codexapp.Client, g ReviewGate, p ReviewPermit) error {
	fenced := codexapp.WithWriteFence(write, func() bool {
		return g.ConsumeRemote(write, p, material, sampleAllowed) == nil
	})
	return c.CallWithWriteContext(ctx, fenced, "turn/start", map[string]string{"threadId": p.Target.SessionID, "content": material}, nil)
}

func TestReviewQueuedWrite(t *testing.T) {
	for _, change := range []string{"disconnect", "host-revoke", "replace-generation", "replace-connection", "occupied", "cancel", "no-authorizer", "relay-revoke", "host-revoke-at-reply", "expired"} {
		t.Run(change, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			c, out, _ := reviewPipe(t)
			g, p, s := reviewTestGate(t, true)
			disconnected := make(chan struct{})
			g.Disconnect = disconnected
			var challenges atomic.Int32
			g.Authorize = func(context.Context, ReviewPermit, string) bool {
				challenges.Add(1)
				if change == "host-revoke-at-reply" {
					s.Dispatch = false
				}
				return change != "relay-revoke"
			}
			if change == "no-authorizer" {
				g.Authorize = nil
			}

			// An unrelated command owns the actual client lock, but sends no data.
			locked, release := make(chan struct{}), make(chan struct{})
			owner := codexapp.WithWriteFence(ctx, func() bool {
				close(locked)
				select {
				case <-release:
				case <-ctx.Done():
				}
				return false
			})
			first := make(chan error, 1)
			go func() { first <- c.Call(owner, "test-lock", nil, nil) }()
			select {
			case <-locked:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			var write context.Context
			var stop context.CancelFunc
			if change == "expired" {
				write, stop = context.WithDeadline(ctx, time.Unix(0, 0))
			} else {
				write, stop = context.WithCancel(ctx)
			}
			defer stop()
			q := &queuedReview{Context: write, waiting: make(chan struct{})}
			result := make(chan error, 1)
			go func() { result <- writeReview(ctx, q, c, g, p) }()
			select {
			case <-q.waiting:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if challenges.Load() != 0 {
				t.Fatal("challenged before lock")
			}
			switch change {
			case "disconnect":
				close(disconnected)
			case "host-revoke":
				s.Dispatch = false
			case "replace-generation":
				s.Target.Generation = "replacement"
			case "replace-connection":
				s.Target.Connection = "replacement"
			case "occupied":
				s.Empty = false
			case "cancel":
				stop()
			}
			close(release)
			if !errors.Is(<-first, codexapp.ErrRequestNotWritten) || !errors.Is(<-result, codexapp.ErrRequestNotWritten) || out.calls.Load() != 0 {
				t.Fatal("unexpected transport write")
			}
			want := int32(0)
			if change == "relay-revoke" || change == "host-revoke-at-reply" {
				want = 1
			}
			if challenges.Load() != want {
				t.Fatal("unexpected challenge count", challenges.Load())
			}
		})
	}
}

// A complete frame can arrive before the acknowledgement. Losing the latter
// must not be classified as a definite non-write or permit another start.
func TestReviewAfterTransportWrite(t *testing.T) {
	for _, lost := range []bool{false, true} {
		name := "received"
		if lost {
			name = "receipt-lost"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			c, out, peer := reviewPipe(t)
			if err := peer.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
				t.Fatal(err)
			}
			g, p, s := reviewTestGate(t, true)
			done := make(chan struct{})
			g.Disconnect = done
			write, stop := context.WithCancel(ctx)
			defer stop()
			result := make(chan error, 1)
			go func() { result <- writeReview(ctx, write, c, g, p) }()
			raw, err := bufio.NewReader(peer).ReadBytes('\n')
			var frame struct {
				ID     int
				Method string
				Params map[string]string
			}
			if err != nil || json.Unmarshal(raw, &frame) != nil || frame.ID <= 0 || frame.Method != "turn/start" || frame.Params["threadId"] != p.Target.SessionID || sampleSum([]byte(frame.Params["content"])) != p.PreviewSHA256 {
				t.Fatal("missing or mismatched frame")
			}
			close(done)
			stop()
			if lost {
				peer.Close()
			} else if err := json.NewEncoder(peer).Encode(map[string]any{"id": frame.ID, "result": true}); err != nil {
				t.Fatal(err)
			}
			err = <-result
			// readLoop can return EOF to the pending RPC or signal client
			// closure first. Neither means the complete frame was never written.
			closed := errors.Is(err, io.EOF) || errors.Is(err, codexapp.ErrClosed)
			if (lost && (!closed || errors.Is(err, codexapp.ErrRequestNotWritten))) || (!lost && err != nil) || out.calls.Load() != 1 {
				t.Fatal("receipt classification", err, out.calls.Load())
			}
			// Fresh client and connection, same durable request and target.
			next, w, _ := reviewPipe(t)
			g.Disconnect = make(chan struct{})
			s.Target.Connection = "reconnected"
			p.Target = s.Target
			g.Authorize = func(context.Context, ReviewPermit, string) bool { t.Error("repeated authorization"); return false }
			for _, id := range []string{p.RequestID, "r53-another"} {
				p.RequestID = id
				if err := writeReview(ctx, ctx, next, g, p); !errors.Is(err, codexapp.ErrRequestNotWritten) || w.calls.Load() != 0 {
					t.Fatal("second delivery", err)
				}
			}
		})
	}
}
