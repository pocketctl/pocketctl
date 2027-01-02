//go:build darwin || linux

package workspacelite

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const material = "Review the recovery boundary. 仅核对授权材料。"

func reviewTestGate(t *testing.T, remote bool) (ReviewGate, ReviewPermit, *ReviewState) {
	t.Helper()
	dir := func() string {
		path, e := filepath.EvalSymlinks(t.TempDir())
		if e != nil || os.Chmod(path, 0700) != nil {
			t.Fatal("test directory")
		}
		return path
	}
	target := dir()
	src := ReviewPeer{"r5-c", "source", "9007199254740993", "v1", "conn1", "gen1"}
	dst := ReviewPeer{"r5-c", "review", "9007199254740994", "v1", "conn1", "gen2"}
	s := &ReviewState{User: "51", Source: src, Target: dst, TargetRoot: target, TargetWorkspace: localScope(t, target, nil).Workspace, Dispatch: true, Managed: true, Idle: true, Empty: true, ReadOnly: true}
	t.Cleanup(func() { s.Dispatch = false })
	version := sampleSum([]byte("remote challenge fixture"))
	if remote {
		s.Source.DaemonID = "source-daemon"
		s.Source.Connection = "conn2"
	} else {
		g, _ := fixture(t)
		root := g.Repos[0].Path
		sampleWrite(t, root+"/item", "before")
		s.Files = localScope(t, root, map[string]string{"item": ""})
		packet, e := SampleFiles(t.Context(), s.Files, sampleAllowed)
		if e != nil {
			t.Fatal(e)
		}
		version = packet.Version
	}
	return ReviewGate{Journal: dir(), Live: func() (ReviewState, bool) { return *s, true }, Disconnect: make(chan struct{}), Authorize: func(context.Context, ReviewPermit, string) bool { return true }}, ReviewPermit{User: s.User, RequestID: "r51-c-review", PreviewSHA256: sampleSum([]byte(material)), Version: version, Expires: time.Now().Add(20 * time.Second).UnixMilli(), Source: s.Source, Target: s.Target}, s
}

func TestReviewLocal(t *testing.T) {
	g, p, s := reviewTestGate(t, false)
	ctx := t.Context()
	if g.ConsumeRemote(ctx, p, material, sampleAllowed) == nil {
		t.Fatal("same-host as remote")
	}
	if err := g.Check(ctx, p, material); err != nil {
		t.Fatal(err)
	}
	path := s.Files.Root + "/item"
	sampleWrite(t, path, "second")
	if err := g.Consume(ctx, p, material); err != ErrChanged {
		t.Fatal("dirty content", err)
	}
	sampleWrite(t, path, "before")
	scope := s.Files
	scope.Preview = true
	packet, err := SampleFiles(ctx, scope, sampleAllowed)
	if err != nil {
		t.Fatal(err)
	}
	attach := func() string {
		raw, _ := json.Marshal(packet)
		body := material + reviewMarker + string(raw)
		p.PreviewSHA256 = sampleSum([]byte(body))
		return body
	}
	packet.Text[0] = "forged"
	body := attach()
	if err := g.Consume(ctx, p, body); err != ErrChanged {
		t.Fatal("tampered attachment", err)
	}
	packet.Text[0] = "before"
	body = attach()
	if err := g.Consume(ctx, p, body); err != nil {
		t.Fatal(err)
	}
	if err := g.Consume(ctx, p, body); err != ErrReviewUsed {
		t.Fatal("replay", err)
	}
}

func TestReviewRemoteBoundary(t *testing.T) {
	g, p, s := reviewTestGate(t, true)
	ctx := t.Context()
	if g.Consume(ctx, p, material) == nil || g.ConsumeRemote(ctx, p, material, nil) == nil {
		t.Fatal("missing challenge")
	}
	for name, change := range map[string]func(*ReviewState){
		"read only grant": func(s *ReviewState) { s.Dispatch = false },
		"observer":        func(s *ReviewState) { s.Managed = false },
		"busy":            func(s *ReviewState) { s.Idle = false },
		"writable":        func(s *ReviewState) { s.ReadOnly = false },
		"occupied":        func(s *ReviewState) { s.Empty = false },
		"owner":           func(s *ReviewState) { s.User = "52" },
		"generation":      func(s *ReviewState) { s.Target.Generation = "new" },
		"connection":      func(s *ReviewState) { s.Source.Connection = "other" },
		"row":             func(s *ReviewState) { s.Target.Row = "12" },
		"revision":        func(s *ReviewState) { s.Source.Revision = "new" },
		"workspace":       func(s *ReviewState) { s.TargetWorkspace = "other" },
		"source path":     func(s *ReviewState) { s.Files.Root = s.TargetRoot },
	} {
		changed := *s
		change(&changed)
		x := g
		x.Live = func() (ReviewState, bool) { return changed, true }
		if x.ConsumeRemote(ctx, p, material, sampleAllowed) != ErrDenied {
			t.Fatal(name)
		}
	}
	for _, body := range []string{material + " ", material + reviewMarker + "{}"} {
		q := p
		if strings.Contains(body, reviewMarker) {
			q.PreviewSHA256 = sampleSum([]byte(body))
		}
		if g.ConsumeRemote(ctx, q, body, sampleAllowed) != ErrDenied {
			t.Fatal("wrong preview or attachment")
		}
	}
	for _, expiry := range []int64{time.Now().UnixMilli(), time.Now().Add(time.Hour).UnixMilli()} {
		q := p
		q.Expires = expiry
		if g.ConsumeRemote(ctx, q, material, sampleAllowed) != ErrDenied {
			t.Fatal("lifetime")
		}
	}
	if g.ConsumeRemote(ctx, p, material, func() bool { return false }) != ErrDenied {
		t.Fatal("signature")
	}
	if g.ConsumeRemote(ctx, p, material, func() bool { s.Dispatch = false; return true }) != ErrDenied {
		t.Fatal("revocation")
	}
	s.Dispatch = true
	cancelled, cancel := context.WithCancel(ctx)
	if g.ConsumeRemote(cancelled, p, material, func() bool { cancel(); return true }) != ErrDenied {
		t.Fatal("disconnect")
	}
	if err := g.ConsumeRemote(ctx, p, material, sampleAllowed); err != nil {
		t.Fatal(err)
	}
}

func TestReviewReplacement(t *testing.T) {
	g, p, s := reviewTestGate(t, true)
	root := s.TargetRoot
	old := filepath.Join(t.TempDir(), "old")
	if err := os.Rename(root, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(old, root); err != nil {
		t.Fatal(err)
	}
	if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrDenied {
		t.Fatal("symlink")
	}
	s.TargetRoot = filepath.Join(filepath.Dir(old), "replacement")
	if err := os.Mkdir(s.TargetRoot, 0700); err != nil {
		t.Fatal(err)
	}
	if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrDenied {
		t.Fatal("replacement")
	}
}

func TestReviewSingleConsumption(t *testing.T) {
	g, p, s := reviewTestGate(t, true)
	var writes atomic.Int32
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			e := g.ConsumeRemote(t.Context(), p, material, sampleAllowed)
			if e == nil {
				writes.Add(1)
			} else if e != ErrReviewUsed {
				t.Error(e)
			}
		})
	}
	wg.Wait()
	if writes.Load() != 1 {
		t.Fatal(writes.Load())
	}
	restarted := ReviewGate{Journal: g.Journal, Live: g.Live, Disconnect: make(chan struct{}), Authorize: g.Authorize}
	if e := restarted.ConsumeRemote(t.Context(), p, material, func() bool { t.Fatal("repeated challenge"); return false }); e != ErrReviewUsed {
		t.Fatal(e)
	}
	p.RequestID = "r51-c-another"
	if e := restarted.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrReviewUsed {
		t.Fatal("different number same target", e)
	}
	s.Dispatch = false
	if e := restarted.ConsumeRemote(t.Context(), p, material, sampleAllowed); e != ErrDenied {
		t.Fatal(e)
	}
}

func TestReviewRevokeAfterReservation(t *testing.T) {
	g, p, s := reviewTestGate(t, true)
	old := g.Live
	g.Live = func() (ReviewState, bool) {
		items, e := os.ReadDir(g.Journal)
		return *s, e == nil && len(items) == 0
	}
	if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrDenied {
		t.Fatal("late revoke")
	}
	g.Live = old
	if g.ConsumeRemote(t.Context(), p, material, sampleAllowed) != ErrReviewUsed {
		t.Fatal("ambiguous write reopened")
	}
}

func TestReviewMaterialLimit(t *testing.T) {
	g, p, _ := reviewTestGate(t, true)
	body := strings.Repeat("📄", 16000)
	p.PreviewSHA256 = sampleSum([]byte(body + "x"))
	if g.ConsumeRemote(t.Context(), p, body+"x", sampleAllowed) != ErrDenied {
		t.Fatal("oversize material")
	}
	p.PreviewSHA256 = sampleSum([]byte(body))
	if e := g.ConsumeRemote(t.Context(), p, body, sampleAllowed); e != nil {
		t.Fatal(e)
	}
}
