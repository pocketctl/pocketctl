package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPilotOneUseAndRevocation(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "policy")
	t.Setenv("POCKETCTL_PILOT_FILE", file)
	set := func(s string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
	}
	set(`{"1":{"revision":"g1","hosts":["h"],"sources":["daemon","terminal"],"allow":["message","handoff","review"]}}`)
	key := uuid.NewString()
	ticket := pilotTicket{User: "1", Host: "h", Revision: "g1", Action: "message", Request: "q", Source: "daemon", Mode: "review", Origin: "s", OriginRow: "4", OriginSource: "terminal", Expires: time.Now().Add(time.Minute).UnixMilli()}
	raw, err := json.Marshal(ticket)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, key), raw, 0600); err != nil {
		t.Fatal(err)
	}
	var sent atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, ok := consumePilotTicket(dir, key); ok {
				sent.Add(1)
			}
		}()
	}
	wg.Wait()
	if sent.Load() != 1 {
		t.Fatal(sent.Load())
	}
	// A restored source file must not overwrite a previous claim.
	if err := os.WriteFile(filepath.Join(dir, key), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := consumePilotTicket(dir, key); ok {
		t.Fatal("consumed an already claimed ticket")
	}
	if _, ok := consumePilotTicket(dir, "../"+key); ok {
		t.Fatal("invalid handle")
	}
	set(`{"1":{"revision":"g1","hosts":["h"],"sources":["daemon","terminal"],"allow":["message","handoff"]}}`)
	if ticket.live() {
		t.Fatal("review revoked")
	}
	set(`{"1":{"revision":"g2","hosts":["h"],"sources":["daemon","terminal"],"allow":["message","handoff","review"]}}`)
	if ticket.live() {
		t.Fatal("stale generation")
	}
	ticket.Revision = "g2"
	ticket.Expires = time.Now().UnixMilli()
	if ticket.live() {
		t.Fatal("expired")
	}
}
