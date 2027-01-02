//go:build darwin || linux

package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPilotWorkspaceOneUse(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	key := uuid.NewString()
	put := func(exp int64) {
		raw, _ := json.Marshal(workspaceRPC{User: "1", Revision: "g1", Op: "confirm", Expires: exp})
		if err := os.WriteFile(filepath.Join(dir, key+".workspace"), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	future := time.Now().Add(time.Minute).UnixMilli()
	put(future)
	var count atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r, ok := consumeWorkspaceRPC(dir, key, "confirm"); ok && r.User == "1" {
				count.Add(1)
			}
		}()
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatal(count.Load())
	}
	put(future)
	if _, ok := consumeWorkspaceRPC(dir, key, "confirm"); ok {
		t.Fatal("consumed an already claimed workspace request")
	}
	key = uuid.NewString()
	put(future)
	if _, ok := consumeWorkspaceRPC(dir, key, "preview"); ok {
		t.Fatal("changed action")
	}
	key = uuid.NewString()
	put(0)
	if _, ok := consumeWorkspaceRPC(dir, key, "confirm"); ok {
		t.Fatal("expired")
	}
}
func TestPilotWorkspacePinAndExpiry(t *testing.T) {
	dir, _ := filepath.EvalSymlinks(t.TempDir())
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "scope")
	data := []byte(`{"User":"1","Workspace":"root","Generation":"g","Binding":{"revision":"x"}}`)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	r := workspaceRPC{User: "1", Digest: fmt.Sprintf("%x", sha256.Sum256(data))}
	if _, ok := r.enrollment(path); !ok {
		t.Fatal("no pin")
	}
	r.User = "2"
	if _, ok := r.enrollment(path); ok {
		t.Fatal("wrong owner")
	}
	r.User = "1"
	if err := os.WriteFile(path, append(data, ' '), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := r.enrollment(path); ok {
		t.Fatal("grant changed")
	}
	t.Setenv("POCKETCTL_PILOT_FILE", path)
	ticket := pilotTicket{User: "1", Host: "h", Revision: "g", Request: "q", Action: "workspace.query", Source: "daemon", Expires: time.Now().Add(time.Minute).UnixMilli()}
	for _, exp := range []int64{ticket.Expires, 0} {
		if err := os.WriteFile(path, []byte(fmt.Sprintf(`{"1":{"hosts":["h"],"revision":"g","sources":["daemon"],"allow":["workspace.query"],"expires":%d}}`, exp)), 0600); err != nil {
			t.Fatal(err)
		}
		if ticket.live() != (exp > 0) {
			t.Fatal("expired grant")
		}
	}
}
