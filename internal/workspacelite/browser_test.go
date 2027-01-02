package workspacelite

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Local fixture only. Its fake catalog, sessions and platform must never be
// registered as a daemon or relay endpoint.
func TestLocalBrowser(t *testing.T) {
	dir := os.Getenv("PCTL_WORKSPACE_UI_FIXTURE")
	if dir == "" {
		t.Skip("optional browser build")
	}
	h, _, _ := fixedHost(t)
	client, err := h.Register(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.Dir(filepath.Join(dir, "dist"))))
	mux.HandleFunc("POST /fixture/{op}", func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Selection
			Fingerprint string `json:"fingerprint"`
		}
		if r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&q) != nil {
			http.Error(w, "invalid", 400)
			return
		}
		ctx := r.Context()
		var value any
		var e error
		switch r.PathValue("op") {
		case "list":
			value, e = client.List(ctx)
		case "check":
			value, e = client.Check(ctx, q.Workspace)
		case "history":
			value, e = client.History(ctx, q.Workspace)
		case "skills":
			value, e = client.Skills(ctx, q.Workspace)
		case "preview":
			var c Call
			c, e = client.Preview(ctx, q.Selection)
			value = map[string]any{"call": c, "fingerprint": c.Fingerprint()}
		case "confirm":
			value, e = client.Confirm(ctx, q.Selection, q.Fingerprint)
		case "read":
			value, e = client.Read(ctx, q.Workspace, q.Request)
		default:
			e = errors.New("unknown")
		}
		if e != nil {
			http.Error(w, "rejected", 403)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(value)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:20950")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(mux)
	server.Listener.Close()
	server.Listener = listener
	server.Start()
	defer server.Close()
	cmd := exec.CommandContext(t.Context(), "node", filepath.Join(dir, "browser.mjs"), server.URL)
	cmd.Dir = dir
	out, e := cmd.CombinedOutput()
	t.Log(string(out))
	if e != nil {
		t.Fatal(e)
	}
}
