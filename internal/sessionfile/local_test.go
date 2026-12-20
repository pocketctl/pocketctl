//go:build darwin || linux

package sessionfile

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func localCommand(t *testing.T, m *Manager, req LocalRequest, answer string, before func()) LocalReply {
	t.Helper()
	server, client := net.Pipe()
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(10 * time.Second))
	go func() { defer server.Close(); m.handleLocal(server) }()
	in, out := json.NewDecoder(client), json.NewEncoder(client)
	if err := out.Encode(req); err != nil {
		t.Fatal(err)
	}
	var result LocalReply
	if err := in.Decode(&result); err != nil {
		t.Fatal(err)
	}
	if result.Confirmation != "" {
		if !strings.Contains(result.Confirmation, req.Session) || !strings.Contains(result.Confirmation, m.options.Owner) {
			t.Fatal("wrong recipient")
		}
		if before != nil {
			before()
		}
		if err := out.Encode(answer); err != nil {
			t.Fatal(err)
		}
		result = LocalReply{}
		if err := in.Decode(&result); err != nil {
			t.Fatal(err)
		}
	}
	wait(t, m)
	return result
}

func TestLocalFileApprovalAndWorktreeLifecycle(t *testing.T) {
	base, other := temp(t), temp(t)
	md, pic, page := filepath.Join(other, "README.md"), filepath.Join(other, "overview.png"), filepath.Join(other, "index.html")
	doc := []byte("# Design\n![overview](overview.png)\n")
	writeUploadFixture(t, md, doc)
	writeUploadFixture(t, page, []byte("<h1>view</h1>"))
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 80, 40))); err != nil {
		t.Fatal(err)
	}
	writeUploadFixture(t, pic, buf.Bytes())
	uploads := make(chan metadata, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var meta metadata
		if json.NewDecoder(r.Body).Decode(&meta) != nil {
			t.Error("bad metadata")
		}
		uploads <- meta
		fmt.Fprint(w, "{\"state\":\"ready\"}")
	}))
	defer server.Close()
	o := opts(t, server, base)
	o.Images = true
	o.Worktree = func(workspace, candidate string) bool { return workspace == base && candidate == other }
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.SetToken(testToken)
	attach := LocalRequest{Action: "attach", Session: "sid", Turn: "native", Path: md, Worktree: other}
	if localCommand(t, m, attach, "cancel", nil).Accepted || len(uploads) != 0 {
		t.Fatal("cancelled")
	}
	changed := func() { writeUploadFixture(t, md, []byte("replacement")) }
	localCommand(t, m, attach, "CONFIRM", changed)
	if len(uploads) != 0 {
		t.Fatal("published changed file")
	}
	writeUploadFixture(t, md, doc)
	for _, bad := range []LocalRequest{
		{Action: "attach", Session: "sid", Turn: "native", Path: md},
		{Action: "attach", Session: "sid", Turn: "native", Path: md, Worktree: other, SnapshotFor: page},
		{Action: "attach", Session: "sid", Turn: "native", Path: pic, Worktree: other, SnapshotFor: filepath.Join(base, "index.html")},
		{Action: "allow-worktree", Session: "sid", Worktree: temp(t)},
		{Action: "attach", Session: "wrong", Turn: "native", Path: md, Worktree: other},
	} {
		if localCommand(t, m, bad, "CONFIRM", nil).Accepted {
			t.Fatal("bad approval")
		}
	}
	if !localCommand(t, m, attach, "CONFIRM", nil).Accepted || len(uploads) != 1 {
		t.Fatal("approval missing")
	}
	meta := <-uploads
	if meta.Generation != 1 || meta.SHA != SHA([]byte("# Design\n〔overview〕\n")) || meta.ID == m.fileID("sid", "README.md") || len(meta.Hashes) != 1 || meta.Hashes[0] != SHA([]byte("sid\x00"+md)) {
		t.Fatalf("%+v", meta)
	}
	attach.Path, attach.SnapshotFor = pic, page
	if !localCommand(t, m, attach, "CONFIRM", nil).Accepted || len(uploads) != 1 {
		t.Fatal("no snapshot")
	}
	snapshot := <-uploads
	if snapshot.Format != "png" || snapshot.Name != "index.html.png" || len(snapshot.Hashes) != 1 || snapshot.Hashes[0] != SHA([]byte("sid\x00"+page)) || snapshot.Size < 1 {
		t.Fatalf("%+v", snapshot)
	}
	if !m.Retry(Retry{Type: "session_file_retry", Session: "sid", ID: snapshot.ID, Generation: 1}) {
		t.Fatal("snapshot retry")
	}
	wait(t, m)
	if len(uploads) != 1 || (<-uploads).ID != snapshot.ID {
		t.Fatal("lost snapshot binding")
	}
	next := func(call string) {
		stamp := writeUploadFixture(t, md, doc)
		if !m.Submit(Evidence{Session: "sid", Turn: "t", Call: call, Expected: SHA(doc), Path: md, At: stamp}) {
			t.Fatal("submit")
		}
		wait(t, m)
	}
	next("unbound")
	if len(uploads) != 0 {
		t.Fatal("implicit directory grant")
	}
	bind := LocalRequest{Action: "allow-worktree", Session: "sid", Worktree: other}
	if !localCommand(t, m, bind, "CONFIRM", nil).Accepted {
		t.Fatal("link")
	}
	next("live")
	if len(uploads) != 1 || (<-uploads).Generation != 2 {
		t.Fatal("generation")
	}
	localCommand(t, m, LocalRequest{Action: "revoke-worktree", Session: "sid"}, "", nil)
	next("revoked")
	if len(uploads) != 0 {
		t.Fatal("grant survived revoke")
	}
	localCommand(t, m, bind, "CONFIRM", nil)
	m.SetToken("")
	m.SetToken(testToken)
	next("disconnected")
	if len(uploads) != 0 {
		t.Fatal("grant survived disconnect")
	}
	if err := os.Symlink(md, filepath.Join(base, "link.md")); err != nil {
		t.Fatal(err)
	}
	if localCommand(t, m, LocalRequest{Action: "attach", Session: "sid", Turn: "n", Path: filepath.Join(base, "link.md")}, "CONFIRM", nil).Accepted {
		t.Fatal("followed link")
	}
}

func TestPrivateConfirmationSocket(t *testing.T) {
	base := temp(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("no upload without approval")
	}))
	defer server.Close()
	o := opts(t, server, base)
	// Darwin's Unix domain socket path is limited to 104 bytes.
	var err error
	o.Directory, err = os.MkdirTemp("/tmp", "pc-files-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(o.Directory)
	m, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ln, err := m.ListenLocal()
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	socket := LocalSocket(o.Directory)
	info, err := os.Lstat(socket)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("not private")
	}
	m.SetToken(testToken)
	doc := filepath.Join(base, "one.html")
	writeUploadFixture(t, doc, []byte("<h1>Heading</h1><script>void 0</script>"))
	conn, err := net.DialTimeout("unix", socket, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	in, out := json.NewDecoder(conn), json.NewEncoder(conn)
	if err := out.Encode(LocalRequest{Action: "attach", Session: "sid", Turn: "native", Path: doc}); err != nil {
		t.Fatal(err)
	}
	var reply LocalReply
	if err := in.Decode(&reply); err != nil || !strings.Contains(reply.Confirmation, "Static preview only") {
		t.Fatalf("%v %+v", err, reply)
	}
	m.SetToken("")
	m.SetToken(testToken)
	if err := out.Encode("CONFIRM"); err != nil {
		t.Fatal(err)
	}
	if err := in.Decode(&reply); err != nil || reply.Accepted || reply.Error == "" {
		t.Fatal("stale approval not rejected")
	}
}
