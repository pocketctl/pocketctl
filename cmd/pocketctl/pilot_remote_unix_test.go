//go:build darwin || linux

package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRemoteProbeBinding(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "scope")
	t.Setenv("POCKETCTL_PILOT_REMOTE_BINDINGS", path)
	t.Setenv("POCKETCTL_PILOT_REMOTE_READ", "1")
	t.Setenv("POCKETCTL_PILOT_INSPECT_SOCKET", "")
	t.Setenv("POCKETCTL_PILOT_TICKETS", "")
	if validPilotRelay("ws://example.invalid") || validPilotRelay("ws://127.0.0.1:1@elsewhere") || !validPilotRelay("wss://example.invalid") {
		t.Fatal("relay boundary")
	}
	b := probeBinding{User: "1", Host: "test", Row: "4", Session: "one", Revision: "new", Generation: "g", Source: "terminal", Key: strings.Repeat("ab", 32), Expires: time.Now().UnixMilli() + 15000}
	c := probeChallenge{User: b.User, Host: b.Host, Row: b.Row, Session: b.Session, Revision: b.Revision, Generation: b.Generation, Source: b.Source, Expires: b.Expires - 12000}
	write := func(rows ...probeBinding) {
		raw, _ := json.Marshal(rows)
		if err := os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(b)
	if _, ok := readProbeBinding(c); !ok {
		t.Fatal("valid probe")
	}
	for _, field := range []*string{&c.User, &c.Host, &c.Row, &c.Session, &c.Revision, &c.Generation, &c.Source, &c.Enrollment} {
		prev := *field
		*field = "changed"
		if _, ok := readProbeBinding(c); ok {
			t.Fatal("wrong binding")
		}
		*field = prev
	}
	long := b
	long.Expires = time.Now().Add(2 * time.Hour).UnixMilli()
	write(long)
	if _, ok := readProbeBinding(c); ok {
		t.Fatal("overlong host binding")
	}
	write(b, b)
	if _, ok := readProbeBinding(c); ok {
		t.Fatal("ambiguous host")
	}
	write(b)
	c.Expires = 0
	if _, ok := readProbeBinding(c); ok {
		t.Fatal("expired")
	}
	t.Setenv("POCKETCTL_PILOT_TICKETS", dir)
	if validPilotRelay("wss://example.invalid") {
		t.Fatal("remote write tickets")
	}
}

func TestRemotePilotGrantLifetime(t *testing.T) {
	t.Setenv("POCKETCTL_PILOT_REMOTE_READ", "1")
	file := filepath.Join(t.TempDir(), "policy")
	t.Setenv("POCKETCTL_PILOT_FILE", file)
	now := time.Now()
	ms := now.UnixMilli()
	if remoteLifetimeOK(ms, ms) || !remoteLifetimeOK(ms, ms+3600000) || remoteLifetimeOK(ms, ms+3600001) {
		t.Fatal("expected remaining lifetime in (0, 1h]")
	}
	grant := map[string]any{"revision": "rev", "hosts": []string{"h"}, "sources": []string{"daemon"}, "allow": []string{"review.dispatch"}}
	ticket := pilotTicket{User: "1", Host: "h", Revision: "rev", Request: "q", Source: "daemon", Action: "review.dispatch", Expires: now.Add(time.Minute).UnixMilli()}
	check := func(name string, want bool) {
		t.Helper()
		raw, err := json.Marshal(map[string]any{"1": grant})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, raw, 0600); err != nil {
			t.Fatal(err)
		}
		if ticket.live() != want {
			t.Errorf("%s: expected live=%v", name, want)
		}
	}
	check("missing", false)
	grant["expires"] = nil
	check("null", false)
	grant["expires"] = now.UnixMilli()
	check("expired", false)
	grant["expires"] = now.Add(2 * time.Hour).UnixMilli()
	check("overlong", false)
	grant["expires"] = now.Add(10 * time.Minute).UnixMilli()
	check("short", true)
	grant["revision"], ticket.Revision = " ", " "
	check("blank revision", false)
	ticket.Revision = "rev"
	grant["revision"] = "next"
	check("replaced", false)
	grant["revision"] = "rev"
	delete(grant, "expires")
	check("removed", false)
}
