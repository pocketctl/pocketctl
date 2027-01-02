//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

// The opt-in, same-machine inspector has no command or file-reading endpoint.
// It measures runtime state. An idle snapshot is not a lease on a writer.
type inspectionRuntime interface {
	ListSessions() []session.SessionInfo
	ValidateExecutionIdentity(string) error
	GetPermissionMeta(string) (*protocol.PermissionConfig, bool, []string, bool)
}
type inspection struct {
	Host       string `json:"host"`
	Session    string `json:"session"`
	Cwd        string `json:"cwd"`
	Workspace  string `json:"workspace"`
	Started    string `json:"started"`
	Sandbox    string `json:"sandbox"`
	Approval   string `json:"approval"`
	Idle       bool   `json:"idle"`
	Source     string `json:"source"`
	Role       string `json:"role"`
	Generation string `json:"generation"`
	Mutable    bool   `json:"mutable"`
}

func inspectManagedSession(sm inspectionRuntime, policy *session.CwdPolicy, host, id string) *inspection {
	if id == "" || host == "" || policy == nil || sm.ValidateExecutionIdentity(id) != nil {
		return nil
	}
	var result *inspection
	for _, s := range sm.ListSessions() {
		if s.SessionID != id {
			continue
		}
		if result != nil || (s.Source != "daemon" && s.Source != "terminal") || s.Agent != "codex" || s.ForkedFromID != "" || s.ControlMode != protocol.ControlManaged || s.StartedAt.IsZero() {
			return nil
		}
		if !filepath.IsAbs(s.Cwd) || policy.Allows(s.Cwd) != nil {
			return nil
		}
		real, err := filepath.EvalSymlinks(s.Cwd)
		if err != nil || real != s.Cwd {
			return nil
		}
		st, err := os.Stat(real)
		if err != nil || !st.IsDir() {
			return nil
		}
		raw, ok := st.Sys().(*syscall.Stat_t)
		if !ok {
			return nil
		}
		var role, generation string
		if session.PilotEnabled() {
			bound, yes := sm.(*session.SessionManager)
			if !yes {
				return nil
			}
			root, gen, live := bound.PilotRuntime(id)
			if !live || root.Cwd != real || ((root.Role == "source") != (s.Source == "terminal")) {
				return nil
			}
			role, generation = root.Role, gen
		} else if s.Source != "daemon" {
			return nil
		}
		perm, mutable, _, ok := sm.GetPermissionMeta(id)
		if !ok || perm == nil || perm.DangerousBypass || perm.Agent != "codex" ||
			(perm.SandboxMode != "read-only" && perm.SandboxMode != "workspace-write") || (perm.ApprovalPolicy != "never" && !(role != "" && perm.ApprovalPolicy == "on-request" && perm.SandboxMode == "workspace-write")) {
			return nil
		}
		if role == "review" && (perm.SandboxMode != "read-only" || perm.ApprovalPolicy != "never") {
			return nil
		}
		result = &inspection{Source: s.Source, Role: role, Generation: generation, Host: host, Session: id, Cwd: real, Started: s.StartedAt.UTC().Format(time.RFC3339Nano),
			Workspace: host + ":" + strconv.FormatUint(uint64(raw.Dev), 10) + ":" + strconv.FormatUint(uint64(raw.Ino), 10),
			Sandbox:   perm.SandboxMode, Approval: perm.ApprovalPolicy, Idle: s.Status == protocol.StatusIdle, Mutable: mutable}
	}
	return result
}
func startPilotInspector(ctx context.Context, path, host string, sm inspectionRuntime, policy *session.CwdPolicy) error {
	dir := filepath.Dir(path)
	real, err := filepath.EvalSymlinks(dir)
	if err != nil || !filepath.IsAbs(path) || real != dir {
		return errors.New("private canonical directory required")
	}
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0700 || int(st.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return errors.New("private owner required")
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	if err = os.Chmod(path, 0600); err != nil {
		listener.Close()
		return err
	}
	srv := &http.Server{ReadTimeout: 2 * time.Second, WriteTimeout: 18 * time.Second, IdleTimeout: 2 * time.Second, MaxHeaderBytes: 4096, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" && r.URL.Path == "/review-files" {
			serveFileSample(w, r, host, sm, policy)
			return
		}
		if r.Method == "POST" && strings.HasPrefix(r.URL.Path, "/workspace/") {
			serveWorkspace(w, r, host, sm, policy)
			return
		}
		if r.Method == "GET" && r.URL.Path == "/roots" && r.URL.Query().Get("host") == host {
			m, err := session.ReadPilotManifest()
			if err != nil || m.Host != host || m.Account != r.URL.Query().Get("user") {
				http.NotFound(w, r)
				return
			}
			roots := []map[string]string{}
			for _, root := range m.Roots {
				if !root.Create || (root.Role != "execute" && root.Role != "review") || root.HomeID() == "" || policy == nil || policy.Allows(root.Cwd) != nil {
					continue
				}
				busy := false
				for _, s := range sm.ListSessions() {
					if s.Cwd == root.Cwd {
						busy = true
					}
				}
				if !busy {
					roots = append(roots, map[string]string{"cwd": root.Cwd, "workspace": root.Workspace, "home": root.HomeID(), "role": root.Role})
				}
			}
			_ = json.NewEncoder(w).Encode(roots)
			return
		}
		if r.Method != "GET" || r.URL.Path != "/session" || r.URL.Query().Get("host") != host {
			http.NotFound(w, r)
			return
		}
		proof := inspectManagedSession(sm, policy, host, r.URL.Query().Get("id"))
		if proof == nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(proof)
	})}
	go func() { <-ctx.Done(); _ = srv.Close() }()
	go func() { _ = srv.Serve(listener) }()
	return nil
}
