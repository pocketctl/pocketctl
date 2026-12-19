//go:build darwin || linux

package sessionfile

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == ImageCommand {
		os.Exit(ImageWorker(os.Args[2], os.Stdin, os.Stdout))
	}
	os.Exit(m.Run())
}

const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const testUpload = "5fa5c28c-6bf2-4a5c-8952-1f12b2768da0"

func opts(t *testing.T, server *httptest.Server, root string) Options {
	t.Helper()
	return Options{Directory: t.TempDir(), Owner: "me", Host: "host", Relay: "ws" + strings.TrimPrefix(server.URL, "http") + "/ws",
		HTTP: server.Client(), Resolve: func(id string, retry bool) (string, string, bool) { return root, "", id == "sid" }}
}

func temp(t *testing.T) string {
	p, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// Give positive upload fixtures the same wall-clock timestamp as their
// native event. Linux may stamp WriteFile with an earlier coarse clock tick.
func writeUploadFixture(t *testing.T, path string, data []byte) time.Time {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now()
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	return stamp
}

func wait(t *testing.T, m *Manager) {
	t.Helper()
	until := time.Now().Add(10 * time.Second)
	for time.Now().Before(until) {
		m.mu.Lock()
		left := len(m.processing)
		m.mu.Unlock()
		if left == 0 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("capture workers did not drain")
}

func TestManagerUploadRetryAndReplay(t *testing.T) {
	root := temp(t)
	var uploads = make(chan metadata, 16)
	var bodies = make(chan []byte, 16)
	var commits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testToken {
			t.Error("upload credential missing")
		}
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/api/v1/daemon/sessions/sid/files/uploads":
			if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" {
				t.Error("preflight method")
			}
			var meta metadata
			if json.Unmarshal(body, &meta) != nil || bytes.Contains(body, []byte(root)) {
				t.Error("leaked root or invalid metadata")
			}
			uploads <- meta
			if meta.Failure != "" {
				fmt.Fprint(w, `{"state":"failed"}`)
				return
			}
			fmt.Fprint(w, `{"state":"uploading","uploadId":"`+testUpload+`"}`)
		case "/api/v1/daemon/file-uploads/" + testUpload + "/body":
			if r.Method != "PUT" || r.Header.Get("Content-Type") != "application/octet-stream" {
				t.Error("binary transport")
			}
			bodies <- body
			fmt.Fprint(w, `{"state":"staged"}`)
		case "/api/v1/daemon/file-uploads/" + testUpload + "/commit":
			if r.Method != "POST" || string(body) != "{}" {
				t.Error("commit shape")
			}
			if commits.Add(1) == 1 {
				w.WriteHeader(503)
				return
			}
			fmt.Fprint(w, `{"state":"ready"}`)
		default:
			t.Errorf("unexpected URL %q", r.URL.Path)
		}
	}))
	defer server.Close()
	o := opts(t, server, root)
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { m.Close() }()
	f := filepath.Join(root, "note.md")
	write := func(text string) Evidence {
		t.Helper()
		data := []byte(text)
		stamp := writeUploadFixture(t, f, data)
		return Evidence{Session: "sid", Turn: "turn", Call: "item", At: stamp, Path: f, Expected: SHA(data)}
	}
	e := write("hello")
	if m.Submit(e) {
		t.Fatal("unnegotiated")
	}
	m.SetToken("invalid")
	if m.Enabled() {
		t.Fatal("bad token")
	}
	m.SetToken(testToken)
	if !m.Submit(e) {
		t.Fatal("fresh event rejected")
	}
	wait(t, m)
	if len(uploads) != 1 || len(bodies) != 1 || commits.Load() != 2 {
		t.Fatalf("preflight %d bodies %d commits %d", len(uploads), len(bodies), commits.Load())
	}
	meta := <-uploads
	if meta.Generation != 1 || !digestRE.MatchString(meta.ID) || meta.SHA != e.Expected || meta.Size != 5 || meta.Format != "markdown" || meta.Name != "note.md" ||
		len(meta.Hashes) != 2 || meta.Hashes[0] != SHA([]byte("sid\x00note.md")) || meta.Hashes[1] != SHA([]byte("sid\x00"+f)) || string(<-bodies) != "hello" {
		t.Fatalf("metadata %#v", meta)
	}
	for _, file := range []string{"key", meta.ID} {
		info, err := os.Lstat(filepath.Join(m.directory, file))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("private state permissions")
		}
		b, _ := os.ReadFile(filepath.Join(m.directory, file))
		if bytes.Contains(b, []byte("hello")) || bytes.Contains(b, []byte(testToken)) {
			t.Fatal("persisted plaintext or token")
		}
	}
	m.Submit(e)
	wait(t, m)
	if len(uploads) != 0 {
		t.Fatal("replayed initial event")
	}
	m.Close()
	m, err = New(o)
	if err != nil {
		t.Fatal(err)
	}
	m.SetToken(testToken)
	if m.Submit(e) {
		t.Fatal("startup replay")
	}
	r := Retry{Type: "session_file_retry", ID: meta.ID, Session: "sid", Generation: 1}
	for _, invalid := range []Retry{{Type: r.Type, ID: r.ID, Session: "other", Generation: 1}, {Type: r.Type, ID: r.ID, Session: "sid", Generation: 2}, {Type: r.Type, ID: SHA([]byte("unknown")), Session: "sid", Generation: 1}} {
		m.Retry(invalid)
		wait(t, m)
	}
	if len(uploads) != 0 {
		t.Fatal("invalid retry reached transport")
	}
	if !m.Retry(r) {
		t.Fatal("valid retry rejected")
	}
	wait(t, m)
	if len(uploads) != 1 || len(bodies) != 1 || (<-uploads).ID != meta.ID || string(<-bodies) != "hello" {
		t.Fatal("lost persistent identity")
	}
	next := write("replacement")
	m.Retry(r)
	wait(t, m)
	if len(uploads) != 1 || len(bodies) != 0 || (<-uploads).Failure != "changed" {
		t.Fatal("retry uploaded an unconfirmed edit")
	}
	next.Turn = "turn2"
	next.Call = "item2"
	next.Path = "./note.md"
	m.Submit(next)
	wait(t, m)
	if len(uploads) != 1 || len(bodies) != 1 {
		t.Fatal("replacement generation missing")
	}
	replacement := <-uploads
	if replacement.Generation != 2 || replacement.ID != meta.ID || string(<-bodies) != "replacement" {
		t.Fatal("wrong generation")
	}
	m.Retry(r)
	wait(t, m)
	if len(uploads) != 0 {
		t.Fatal("stale retry")
	}
	m.SetToken("")
	if m.Retry(r) || m.Submit(next) {
		t.Fatal("disconnected grant")
	}
}

func TestNoAccessAndRedirect(t *testing.T) {
	var redirected, reads atomic.Int32
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { redirected.Add(1) }))
	defer dest.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, dest.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	root := temp(t)
	o := opts(t, server, root)
	o.Resolve = func(string, bool) (string, string, bool) { reads.Add(1); return root, "", true }
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ev := Evidence{Session: "s", Turn: "t", Call: "c", Path: "a.md", At: time.Now()}
	if m.Submit(ev) {
		t.Fatal("no negotiated grant")
	}
	m.SetToken(testToken)
	for _, p := range []string{".env.md", "a.png", "x.pdf", "../secret.md", "notes/../secret.md", "a.jpg", ".git/config.md", "x.gif", "a.go", "x.svg", "a.html?bad", "./a.webp", ".ssh/keys.md"} {
		ev.Path = p
		if m.Submit(ev) {
			t.Errorf("invalid %q admitted", p)
		}
	}
	wait(t, m)
	if reads.Load() != 0 {
		t.Fatal("unapproved source lookup")
	}
	if _, err := m.request(context.Background(), testToken, "POST", "any", nil); err == nil || redirected.Load() != 0 {
		t.Fatal("followed redirect")
	}
	for _, relay := range []string{"ws://prod.example.com/ws", "https://www.example.com/ws", "wss://user@relay/ws", "ws://localhost.host/ws", "wss://relay/ws?token=foo"} {
		if _, err := relayOrigin(relay); err == nil {
			t.Errorf("unsafe origin %q", relay)
		}
	}
}

func TestSecureReadAndExternalImageBinding(t *testing.T) {
	root := temp(t)
	outside := temp(t)
	data := []byte("safe")
	target := filepath.Join(outside, "unsafe.md")
	if err := os.WriteFile(target, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(root, "link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(target, filepath.Join(root, "hardlink.md")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"../unsafe.md", "linked/unsafe.md", "link.md", "hardlink.md", ".ssh/key.md"} {
		if _, reason := readSource(record{Root: root, Relative: path, At: time.Now()}, maxDocument, time.Time{}, false); reason == "" {
			t.Errorf("opened %q", path)
		}
	}
	out := filepath.Join(outside, ".codex", "generated_images", "sid")
	e := Evidence{Session: "sid", Call: "gen-1", GeneratedImage: true, Path: filepath.Join(out, "gen-1.png")}
	if r, ok := bind(e, root, out); !ok || !r.GeneratedImage || r.Relative != "gen-1.png" {
		t.Fatalf("output root denied: %#v", r)
	}
	e.Path = filepath.Join(out, "different.png")
	if _, ok := bind(e, root, out); ok {
		t.Fatal("foreign handle")
	}
}

func TestRiskAndStaticDocuments(t *testing.T) {
	key := "sk-" + strings.Repeat("A", 40)
	for _, input := range []string{
		strings.Repeat("plain ", 180000) + key,
		"-----BEGIN PRIVATE KEY-----", "postgres://me:passwd@host/db",
		`<span data-key="AKIA1234567890ABCDEF"></span>`,
		"https://example.com?X-Amz-Signature=example",
		"password: SuperSecret!", "Bearer 123456789012",
		"身份证 110101199001011232", "电话：13800138000",
		"sk&#45;" + strings.Repeat("x", 40),
	} {
		if !Risky(input) {
			t.Fatal("missed a risk pattern")
		}
	}
	for _, tt := range []struct{ input, format string }{
		{"a\x00b", "markdown"}, {"\xff", "markdown"}, {"<script>alert(1)</script>", "markdown"},
		{"[x](javascript:alert)", "markdown"}, {"![x](https://example.com/pixel.png)", "markdown"},
		{"<p>sk-<em>" + strings.Repeat("A", 30) + "</em></p>", "html"},
		{"<p>x</p><img src='https://example.com?sig=secret'/>", "html"},
	} {
		if _, reason := staticDocument([]byte(tt.input), tt.format); reason == "" {
			t.Fatal("unsafe text")
		}
	}
	b, reason := staticDocument([]byte(`<!doctype html><html><body><script>alert(1)</script><h1 onclick="go()">hello</h1><img src="https://x"/><iframe>bad</iframe></body></html>`), "html")
	if reason != "" || !bytes.Contains(b, []byte("<h1>hello</h1>")) || bytes.ContainsAny(b, "=") || bytes.Contains(b, []byte("bad")) {
		t.Fatalf("static html %q %s", b, reason)
	}
	e := protocol.DaemonEvent{Type: "tool_result", Text: key, Output: key, Input: json.RawMessage(`{"value":"` + key + `"}`), Diff: key, Snapshot: key}
	RedactCodexEvent(&e)
	wire, _ := json.Marshal(e)
	if bytes.Contains(wire, []byte(key)) {
		t.Fatal("ordinary event leaked")
	}
}

func TestIsolatedImages(t *testing.T) {
	im := image.NewNRGBA(image.Rect(0, 0, 40, 30))
	im.Set(1, 1, color.NRGBA{R: 200, G: 10, A: 125})
	for _, format := range []string{"png", "jpeg"} {
		var raw bytes.Buffer
		if format == "png" {
			_ = png.Encode(&raw, im)
		} else {
			_ = jpeg.Encode(&raw, im, nil)
		}
		raw.WriteString("private-gps-metadata")
		b, out, reason := compress(context.Background(), raw.Bytes(), format)
		if reason != "" || out != format || bytes.Contains(b, []byte("private")) {
			t.Fatalf("format=%s reason=%s", out, reason)
		}
		img, decoded, err := image.Decode(bytes.NewReader(b))
		if err != nil || decoded != format || img.Bounds() != im.Bounds() {
			t.Fatal("invalid re-encode")
		}
		if format == "png" {
			_, _, _, alpha := img.At(1, 1).RGBA()
			if alpha == 0 || alpha == 65535 {
				t.Fatal("lost transparency")
			}
			animated := append([]byte{}, raw.Bytes()[:33]...)
			animated = append(animated, []byte("\x00\x00\x00\x00acTL\x00\x00\x00\x00")...)
			animated = append(animated, raw.Bytes()[33:]...)
			if ImageWorker(format, bytes.NewReader(animated), io.Discard) == 0 {
				t.Fatal("accepted APNG")
			}
		}
	}
	if ImageWorker("png", strings.NewReader("<svg>"), io.Discard) == 0 {
		t.Fatal("accepted disguised SVG")
	}
}

func TestFileStreamRedactionDigest(t *testing.T) {
	for _, kind := range []string{"agent_text", "tool_result"} {
		raw := "password=should-not-leak"
		event := protocol.DaemonEvent{Type: kind, Text: raw, Snapshot: raw, Output: raw, StreamID: "stream", Streaming: true, Final: true, TotalBytes: len(raw), ContentHash: SHA([]byte(raw))[:16]}
		RedactCodexEvent(&event)
		if event.TotalBytes != len("[redacted]") || event.ContentHash != SHA([]byte("[redacted]"))[:16] {
			t.Errorf("%s stale stream metadata", kind)
		}
	}
}
func TestFileAuthorizationRevoked(t *testing.T) {
	root := temp(t)
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); fmt.Fprintln(w, "{}") }))
	defer server.Close()
	opt := opts(t, server, root)
	opt.Allowed = func(string, bool) bool { return false }
	m, err := New(opt)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	file := filepath.Join(root, "report.md")
	if err := os.WriteFile(file, []byte("body"), 0600); err != nil {
		t.Fatal(err)
	}
	m.Submit(Evidence{Session: "sid", Turn: "turn", Call: "id", Path: file, At: time.Now(), Expected: SHA([]byte("body"))})
	wait(t, m)
	if calls.Load() != 0 {
		t.Fatal("sent file for excluded session")
	}
}

func TestRecoverUnconfirmedReservation(t *testing.T) {
	root := temp(t)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			http.Error(w, "temporarily unavailable", 503)
			return
		}
		fmt.Fprint(w, `{"state":"ready"}`)
	}))
	defer server.Close()
	o := opts(t, server, root)
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	m.SetToken(testToken)
	file := filepath.Join(root, "todo.md")
	stamp := writeUploadFixture(t, file, []byte("one"))
	m.Submit(Evidence{Session: "sid", Turn: "t", Call: "a", At: stamp, Path: file, Expected: SHA([]byte("one"))})
	wait(t, m)
	m.Close()
	m, err = New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	until := time.Now().Add(4 * time.Second)
	for time.Now().Before(until) && attempts.Load() < 2 {
		time.Sleep(time.Millisecond * 10)
	}
	wait(t, m)
	if attempts.Load() != 2 {
		t.Fatal("a lost reservation was not reconciled once")
	}
}

func TestFileUpdateRequiresNativeResult(t *testing.T) {
	patch := NativePostImage("--- a/one.md\n+++ b/one.md\n@@ -1,2 +1,2 @@\n top\n-old\n+new\n")
	if !verifyPatch([]byte("top\nnew\n"), patch) {
		t.Fatal("verified native edit lost")
	}
	for _, contents := range []string{"top\nold\n", "arbitrary\nnew\n", "new\ntop\n", ""} {
		if verifyPatch([]byte(contents), patch) {
			t.Fatal("accepted unmatched edit")
		}
	}
	if verifyPatch([]byte("anything"), NativePostImage("path only")) {
		t.Fatal("unverified edit accepted")
	}
}

func TestDiscoveryDelayAndPendingRecovery(t *testing.T) {
	root := temp(t)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/files/uploads") {
			t.Error("unexpected body")
		}
		if attempts.Add(1) == 1 {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, `{"state":"ready"}`)
	}))
	defer server.Close()
	o := opts(t, server, root)
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	m.SetToken(testToken)
	file := filepath.Join(root, "a.md")
	stamp := writeUploadFixture(t, file, []byte("data"))
	// Block before the first network request and disconnect.
	m.transfer <- struct{}{}
	m.transfer <- struct{}{}
	if !m.Submit(Evidence{Session: "sid", Turn: "t", Call: "a", At: stamp, Path: file, Expected: SHA([]byte("data"))}) {
		t.Fatal("submit")
	}
	until := time.Now().Add(4 * time.Second)
	for time.Now().Before(until) {
		if entries, _ := os.ReadDir(m.retryDir()); len(entries) > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	m.SetToken("")
	wait(t, m)
	m.Close()
	if attempts.Load() != 0 {
		t.Fatal("sent after disconnect")
	}
	m, err = New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	until = time.Now().Add(4 * time.Second)
	for time.Now().Before(until) && attempts.Load() < 2 {
		time.Sleep(10 * time.Millisecond)
	}
	wait(t, m)
	if attempts.Load() != 2 {
		t.Fatal("missing initial discovery recovery")
	}
	if entries, _ := os.ReadDir(m.retryDir()); len(entries) != 0 {
		t.Fatal("retained a confirmed generation")
	}
}

// Invoked only by the opt-in Relay/PostgreSQL test. No real files, accounts
// or credentials are involved. Only a loopback listener is allowed.
func TestLocalRelayFileProtocol(t *testing.T) {
	port := os.Getenv("TEST_CODEX_FILES_PORT")
	if port == "" {
		t.Skip("requires the local Relay test harness")
	}
	if len(port) > 5 || strings.Trim(port, "0123456789") != "" {
		t.Fatal("invalid port")
	}
	sid := os.Getenv("TEST_CODEX_FILES_SID")
	root := temp(t)
	m, err := New(Options{
		Relay: "ws://127.0.0.1:" + port + "/ws", Directory: t.TempDir(), Owner: "fixture", Host: "local", Images: true,
		HTTP:    &http.Client{Transport: &http.Transport{}, Timeout: 15 * time.Second},
		Resolve: func(id string, _ bool) (string, string, bool) { return root, "", id == sid },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	add := func(call, name string, data []byte) {
		t.Helper()
		stamp := writeUploadFixture(t, filepath.Join(root, name), data)
		if !m.Submit(Evidence{Session: sid, Turn: "t-" + call, Call: call, Path: name, At: stamp, Expected: SHA(data)}) {
			t.Fatal("not admitted", name)
		}
		wait(t, m)
	}
	add("a", "说明.md", []byte("# v1"))
	add("b", "说明.md", []byte("# v2"))
	add("c", "index.html", []byte("<h1>static</h1><script>danger()</script>"))
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 120, 80))); err != nil {
		t.Fatal(err)
	}
	add("d", "image.png", b.Bytes())
	if m.Submit(Evidence{Session: sid, Turn: "t", Call: "e", At: time.Now(), Path: "source.ts"}) {
		t.Fatal("accepted code")
	}
}

func TestExitedRolloutRequiresFreshEvidenceAndAdmission(t *testing.T) {
	root := temp(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		fmt.Fprintln(w, "{}")
	}))
	defer server.Close()
	opt := opts(t, server, root)
	opt.Allowed = func(_ string, admitted bool) bool { return admitted }
	m, err := New(opt)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	path := filepath.Join(root, "short.md")
	stamp := writeUploadFixture(t, path, []byte("fresh"))
	e := Evidence{Session: "sid", Turn: "turn", Call: "id", Path: path, Expected: SHA([]byte("fresh")), ExitedRollout: true}
	e.At = m.started.Add(-time.Second)
	if m.Submit(e) {
		t.Fatal("accepted historical file")
	}
	e.At = stamp
	if !m.Submit(e) {
		t.Fatal("fresh exited rollout rejected")
	}
	wait(t, m)
	if calls.Load() != 1 {
		t.Fatalf("expected one reservation, got %d", calls.Load())
	}
	e.ExitedRollout = false
	e.Call, e.At = "next", time.Now()
	m.Submit(e)
	wait(t, m)
	if calls.Load() != 1 {
		t.Fatal("history admission leaked to next turn")
	}
}
