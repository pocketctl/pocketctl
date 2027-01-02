//go:build darwin || linux

package workspacelite

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// ReviewPermit is converted from an authenticated delivery, never a read probe.
type ReviewPermit struct {
	User, RequestID, PreviewSHA256, Version string
	Expires                                 int64 // Unix milliseconds
	Source, Target                          ReviewPeer
}

type ReviewPeer struct {
	DaemonID, SessionID, Row, Revision, Connection, Generation string
}

// Live reloads the independent host enrollment and managed runtime. It must
// certify a private, immutable, first-turn review target, not client flags.
type ReviewState struct {
	User                                     string
	Source, Target                           ReviewPeer
	Files                                    FileScope // same-host only
	TargetRoot, TargetWorkspace              string
	Dispatch, Managed, Idle, Empty, ReadOnly bool
}

type ReviewGate struct {
	Journal string // stable private 0700 directory outside both sandboxes
	Live    func() (ReviewState, bool)
	// The original WS read pump owns this signal. Reconnects cannot revive it.
	Disconnect <-chan struct{}
	// Authorize must obtain and authenticate a one-use reply on that same
	// connection, bound to nonce, signed envelope, grant and both live peers.
	// It must honor ctx and must not send any native input.
	Authorize func(ctx context.Context, p ReviewPermit, nonce string) bool
}

// ErrReviewUsed includes crash/response-loss cases. Never retry a native write.
var ErrReviewUsed = errors.New("review_already_reserved")

const reviewMarker = "\n\n[pocketctl-reviewed-files-v1]\n"

func (p ReviewPeer) valid() bool {
	n, e := strconv.ParseInt(p.Row, 10, 64)
	if e != nil || n <= 0 || strconv.FormatInt(n, 10) != p.Row {
		return false
	}
	for _, v := range []string{p.DaemonID, p.SessionID, p.Revision, p.Connection, p.Generation} {
		if v == "" || strings.TrimSpace(v) != v || !utf8.ValidString(v) || strings.ContainsAny(v, "\x00\r\n") {
			return false
		}
	}
	return true
}

func (p ReviewPermit) active(ctx context.Context) bool {
	now := time.Now().UnixMilli()
	return ctx.Err() == nil && p.Expires > now && p.Expires <= now+30000
}

func (p ReviewPermit) accepts(body string, remote bool) bool {
	s, t := p.Source, p.Target
	return safeID.MatchString(p.User) && safeID.MatchString(p.RequestID) && s.valid() && t.valid() &&
		(s.DaemonID != t.DaemonID) == remote && (s.Connection != t.Connection) == remote &&
		s.SessionID != t.SessionID && s.Row != t.Row && s.Generation != t.Generation &&
		len(p.Version) == 64 && fullSHA.MatchString(p.Version) && utf8.ValidString(body) &&
		strings.TrimSpace(body) != "" && !strings.ContainsRune(body, 0) && sampleSum([]byte(body)) == p.PreviewSHA256
}

func overlap(a, b string) bool {
	return strings.HasPrefix(a+"/", b+"/") || strings.HasPrefix(b+"/", a+"/")
}

// Open exclusively via pinned, no-follow descriptors. Never create directories.
func reviewDir(path string) (int, unix.Stat_t, error) {
	var st unix.Stat_t
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return -1, st, ErrDenied
	}
	slash, e := unix.Open("/", sampleFlags|unix.O_DIRECTORY, 0)
	if e != nil {
		return -1, st, ErrDenied
	}
	defer unix.Close(slash)
	fd, e := sampleDir(slash, path[1:])
	if e != nil {
		return -1, st, ErrDenied
	}
	if unix.Fstat(fd, &st) != nil || int(st.Uid) != os.Geteuid() || st.Mode&0777 != 0700 {
		unix.Close(fd)
		return -1, st, ErrDenied
	}
	return fd, st, nil
}

// EmptyReviewRoot checks identity and emptiness on the same no-follow
// descriptor. A private runtime home and journal must live elsewhere.
func EmptyReviewRoot(path, host, workspace string) bool {
	fd, st, err := reviewDir(path)
	if err != nil {
		return false
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	if workspace != fmt.Sprintf("%s:%d:%d", host, st.Dev, st.Ino) {
		return false
	}
	_, err = f.Readdirnames(1)
	return err == io.EOF
}

func (g ReviewGate) state(ctx context.Context, p ReviewPermit, remote bool) (ReviewState, bool) {
	var none ReviewState
	if g.Live == nil || !p.active(ctx) {
		return none, false
	}
	s, ok := g.Live()
	if !ok || s.User != p.User || s.Source != p.Source || s.Target != p.Target || !s.Dispatch || !s.Managed || !s.Idle || !s.Empty || !s.ReadOnly ||
		overlap(g.Journal, s.TargetRoot) || s.Files.Preview {
		return none, false
	}
	if remote {
		if s.Files.Root != "" || s.Files.Workspace != "" || s.Files.Host != "" || s.Files.Base != nil {
			return none, false
		}
	} else if s.Files.Host != p.Source.DaemonID || s.Files.Workspace == s.TargetWorkspace || overlap(s.Files.Root, s.TargetRoot) || overlap(s.Files.Root, g.Journal) {
		return none, false
	}
	return s, EmptyReviewRoot(s.TargetRoot, p.Target.DaemonID, s.TargetWorkspace) && p.active(ctx)
}

// Check never reserves or executes. A successful preflight is not a permit.
func (g ReviewGate) Check(ctx context.Context, p ReviewPermit, body string) error {
	return g.review(ctx, p, body, false, false, nil)
}

func (g ReviewGate) Consume(ctx context.Context, p ReviewPermit, body string) error {
	return g.review(ctx, p, body, true, false, nil)
}

// ConsumeRemote never opens a source path. verify authenticates the delivery
// signature only. Neither it nor local Live can prove ongoing Relay approval.
// Call once at the final native write boundary, never as a queue preflight.
func (g ReviewGate) ConsumeRemote(ctx context.Context, p ReviewPermit, body string, verify func() bool) error {
	// Relay limits confirmed material by JS string length (UTF-16 code units).
	units := 0
	for _, r := range body {
		units += utf16.RuneLen(r)
		if units > 32000 {
			return ErrDenied
		}
	}
	if verify == nil || g.Authorize == nil || !g.connected() || strings.Contains(body, "[pocketctl-reviewed-files-v1]") {
		return ErrDenied
	}
	return g.review(ctx, p, body, true, true, verify)
}

func (g ReviewGate) connected() bool {
	if g.Disconnect == nil {
		return false
	}
	select {
	case <-g.Disconnect:
		return false
	default:
		return true
	}
}

func (g ReviewGate) authorizeOnce(ctx context.Context, p ReviewPermit) bool {
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return false
	}
	bounded, cancel := context.WithDeadline(ctx, time.UnixMilli(p.Expires))
	defer cancel()
	go func() {
		select {
		case <-g.Disconnect:
			cancel()
		case <-bounded.Done():
		}
	}()
	return g.connected() && bounded.Err() == nil && g.Authorize(bounded, p, hex.EncodeToString(nonce[:])) &&
		bounded.Err() == nil && g.connected()
}

func (g ReviewGate) review(ctx context.Context, p ReviewPermit, body string, consume, remote bool, verify func() bool) error {
	if !p.accepts(body, remote) {
		return ErrDenied
	}
	s, ok := g.state(ctx, p, remote)
	if !ok {
		return ErrDenied
	}
	dir, st, e := reviewDir(g.Journal)
	if e != nil {
		return ErrDenied
	}
	defer unix.Close(dir)
	pin := digest(s)
	live := func() bool {
		now, ok := g.state(ctx, p, remote)
		return ok && digest(now) == pin && (!remote || g.connected()) && p.active(ctx)
	}
	// Replays are stopped before issuing another challenge. O_EXCL below
	// arbitrates concurrent callers even across processes.
	keys := []string{
		"request-" + digest([]string{p.User, p.RequestID}),
		"target-" + digest([]string{p.User, p.Target.DaemonID, p.Target.SessionID}),
	}
	for _, key := range keys {
		var found unix.Stat_t
		err := unix.Fstatat(dir, key, &found, unix.AT_SYMLINK_NOFOLLOW)
		if err == nil {
			return ErrReviewUsed
		}
		if !errors.Is(err, unix.ENOENT) {
			return ErrDenied
		}
	}
	if remote {
		if !verify() || !live() {
			return ErrDenied
		}
	} else {
		if err := reviewFiles(ctx, s.Files, p.Version, body, live); err != nil {
			return err
		}
	}
	if !consume {
		return nil
	}
	for _, key := range keys {
		fd, err := unix.Openat(dir, key, unix.O_CREAT|unix.O_WRONLY|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
		if errors.Is(err, unix.EEXIST) {
			return ErrReviewUsed
		}
		if err != nil {
			return ErrDenied
		}
		err = unix.Fsync(fd)
		closeErr := unix.Close(fd)
		if err != nil || closeErr != nil {
			return ErrDenied
		}
	}
	if unix.Fsync(dir) != nil {
		return ErrDenied
	}
	if remote {
		// No retry, including denial or a lost reply after the durable claim.
		if !live() || !g.authorizeOnce(ctx, p) {
			return ErrDenied
		}
	} else if err := reviewFiles(ctx, s.Files, p.Version, body, live); err != nil {
		return err
	}
	again, current, e := reviewDir(g.Journal)
	if e != nil {
		return ErrDenied
	}
	unix.Close(again)
	if current.Dev != st.Dev || current.Ino != st.Ino || !live() {
		return ErrDenied
	}
	return nil
}

func reviewFiles(ctx context.Context, s FileScope, version, body string, live func() bool) error {
	packet, e := SampleFiles(ctx, s, live)
	if e != nil {
		return e
	}
	if packet.Version != version {
		return ErrChanged
	}
	_, suffix, attached := strings.Cut(body, reviewMarker)
	if !attached {
		return nil
	}
	var sent FilePacket
	if strings.Contains(suffix, reviewMarker) || json.Unmarshal([]byte(suffix), &sent) != nil ||
		sent.Version != version || digest(sent.Manifest) != version || len(sent.Text) != len(packet.Manifest.Files) {
		return ErrChanged
	}
	for i, f := range packet.Manifest.Files {
		if len(sent.Text[i]) != f.Bytes || sampleSum([]byte(sent.Text[i])) != f.SHA {
			return ErrChanged
		}
	}
	return nil
}
