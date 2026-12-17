//go:build linux || darwin

package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/zcodeapp"
	"golang.org/x/sys/unix"
)

const handoffEnv = "POCKETCTL_UPDATE_HANDOFF_FD"

type transferredSession struct {
	ID, Status, Cwd, Model, Effort, Home, HomeLabel, Branch, Worktree string
	Source, ControlMode, CurrentAgent                                 string
	Permission                                                        *protocol.PermissionConfig
	Started, Activity, TurnStarted                                    time.Time
	PrintStarted                                                      bool
	Line                                                              int64
	Master                                                            int
}

type transferredZcode struct {
	PID, Input, Output, Errors int
	Binary                     string
	Cursor                     zcodeapp.Cursor
}

// Passed through an unlinked, private file descriptor. No conversation,
// input buffer or environment is placed in the persistent update journal.
type DaemonHandoff struct {
	Task, Challenge string
	PID             int
	Plan            UpdatePlan
	Sessions        []transferredSession
	Zcode           *transferredZcode
	Logs            map[int]int
	FDs             []int
	files           map[int]*os.File
}

func (h *DaemonHandoff) duplicate(file *os.File) (int, error) {
	conn, err := file.SyscallConn()
	if err != nil {
		return 0, err
	}
	var fd int
	var dupErr error
	if err = conn.Control(func(raw uintptr) {
		fd, dupErr = unix.FcntlInt(raw, unix.F_DUPFD_CLOEXEC, 3)
	}); err != nil {
		return 0, err
	}
	if dupErr != nil {
		return 0, dupErr
	}
	h.FDs = append(h.FDs, fd)
	return fd, nil
}

func (h *DaemonHandoff) captureSessions(sm *SessionManager) error {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	for id, owner := range h.Plan.Required {
		if owner.Kind != "pty" && owner.Kind != "print" && owner.Kind != "resume" && owner.Kind != "zcode" && owner.Kind != "open" {
			continue
		}
		ps := sm.sessions[id]
		if ps == nil || ps.Agent != owner.Agent {
			return errors.New("session changed during handoff")
		}
		entry := transferredSession{ID: id, Status: ps.Status, Cwd: ps.Cwd, Model: ps.Model, Effort: ps.Effort,
			Home: ps.CodexHomeID, HomeLabel: ps.CodexHomeLabel, Branch: ps.WorktreeBranch, Worktree: ps.WorktreePath,
			Permission: clonePermission(ps.Permission), Started: ps.StartedAt, Activity: ps.LastActivityAt, TurnStarted: ps.TurnStartedAt,
			PrintStarted: ps.ClaudePrintStarted, Source: ps.Source, ControlMode: ps.ControlMode, CurrentAgent: ps.CurrentAgent}
		if owner.Kind == "pty" {
			master, ok := ps.PTY.(interface{ PTYFile() *os.File })
			if !ok || ps.Pid != owner.PID {
				return errors.New("PTY ownership changed")
			}
			fd, err := h.duplicate(master.PTYFile())
			if err != nil {
				return err
			}
			entry.Master = fd
			if ps.Tailer != nil {
				entry.Line = ps.Tailer.ForwardedLine()
			}
		}
		h.Sessions = append(h.Sessions, entry)
	}
	return nil
}

func (h *DaemonHandoff) captureLogs(sm *SessionManager) error {
	sm.mu.RLock()
	provider := sm.codexProvider
	logs := maps.Clone(sm.inheritedLogs)
	sm.mu.RUnlock()
	if provider == nil {
		return nil
	}
	if logs == nil {
		logs = make(map[int]*os.File)
	}
	for _, c := range provider.updateCoordinators() {
		c.mu.Lock()
		if rt := c.runtime; rt != nil && rt.stderrPipe != nil {
			logs[rt.PID] = rt.stderrPipe
		}
		c.mu.Unlock()
	}
	h.Logs = make(map[int]int)
	for pid, file := range logs {
		if h.Plan.Servers[pid] == "" {
			continue
		}
		fd, err := h.duplicate(file)
		if err != nil {
			return err
		}
		h.Logs[pid] = fd
	}
	return nil
}

func (h *DaemonHandoff) captureZcode(sm *SessionManager) (func(), error) {
	sm.mu.RLock()
	c := sm.zcodeManaged
	sm.mu.RUnlock()
	if c == nil {
		return nil, nil
	}
	c.mu.Lock()
	client := c.client
	binary := c.binary
	c.mu.Unlock()
	if client == nil {
		return nil, nil
	}
	proc, ok := client.(*zcodeProcessClient)
	if !ok {
		return nil, errors.New("ZCode transport is not transferable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cursor, resume, err := proc.Pause(ctx)
	if err != nil {
		return nil, err
	}
	z := &transferredZcode{PID: proc.cmd.Process.Pid, Binary: binary, Cursor: cursor}
	for field, file := range map[*int]*os.File{&z.Input: proc.stdin, &z.Output: proc.stdout, &z.Errors: proc.stderr} {
		*field, err = h.duplicate(file)
		if err != nil {
			resume()
			return nil, err
		}
	}
	h.Zcode = z
	return resume, nil
}

func (sm *SessionManager) ExecDaemonUpdate(exe, task, challenge string, expected UpdatePlan, rollback bool) error {
	plan := sm.UpdatePlan(true)
	if plan.Wait != "" {
		return errors.New(plan.Wait)
	}
	if !rollback && !plan.sameOwners(expected) {
		return errors.New("session ownership changed during update")
	}
	h := &DaemonHandoff{Task: task, Challenge: challenge, PID: os.Getpid(), Plan: plan}
	defer func() {
		for _, fd := range h.FDs {
			_ = unix.Close(fd)
		}
	}()
	resume, err := h.captureZcode(sm)
	if err != nil {
		return err
	}
	if resume != nil {
		defer resume()
	}
	if err = h.captureSessions(sm); err != nil {
		return err
	}
	if err = h.captureLogs(sm); err != nil {
		return err
	}
	file, err := os.CreateTemp("", ".pocketctl-handoff-*")
	if err != nil {
		return err
	}
	defer file.Close()
	if err = os.Remove(file.Name()); err != nil {
		return err
	}
	if err = json.NewEncoder(file).Encode(h); err != nil {
		return err
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if final := sm.UpdatePlan(false); final.Wait != "" || !final.sameOwners(plan) {
		return errors.New("handoff invalidated")
	}
	env := append(os.Environ(), handoffEnv+"="+strconv.Itoa(int(file.Fd())))
	// No unrelated subprocess may inherit the descriptors. Originals remain
	// CLOEXEC, so a failed exec leaves their readers and owners intact.
	syscall.ForkLock.Lock()
	defer syscall.ForkLock.Unlock()
	for _, fd := range append(h.FDs, int(file.Fd())) {
		if _, err = unix.FcntlInt(uintptr(fd), unix.F_SETFD, 0); err != nil {
			return err
		}
		defer syscall.CloseOnExec(fd)
	}
	return syscall.Exec(exe, os.Args, env)
}

func (plan UpdatePlan) sameOwners(other UpdatePlan) bool {
	return maps.Equal(plan.Retiring, other.Retiring) && maps.Equal(plan.Servers, other.Servers) && maps.EqualFunc(plan.Required, other.Required, func(a, b UpdateOwner) bool {
		return a.Agent == b.Agent && a.Kind == b.Kind && a.PID == b.PID
	})
}

// TakeDaemonHandoff runs before discovery can spawn any child.
func TakeDaemonHandoff() (*DaemonHandoff, error) {
	value, present := os.LookupEnv(handoffEnv)
	if !present {
		return nil, nil
	}
	os.Unsetenv(handoffEnv)
	fd, err := strconv.Atoi(value)
	if err != nil || fd < 3 {
		return nil, errors.New("invalid daemon handoff descriptor")
	}
	syscall.CloseOnExec(fd)
	file := os.NewFile(uintptr(fd), "daemon-handoff")
	if file == nil {
		return nil, errors.New("missing daemon handoff descriptor")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Nlink != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return nil, errors.New("invalid daemon handoff file")
	}
	var h DaemonHandoff
	if err = json.NewDecoder(file).Decode(&h); err != nil {
		return nil, err
	}
	if h.PID != os.Getpid() || h.Task == "" || h.Challenge == "" {
		return nil, errors.New("stale daemon handoff")
	}
	h.files = make(map[int]*os.File)
	for _, n := range h.FDs {
		if n < 3 || n == fd || h.files[n] != nil {
			return nil, errors.New("invalid inherited descriptor")
		}
		syscall.CloseOnExec(n)
		f := os.NewFile(uintptr(n), "inherited-session")
		if f == nil {
			return nil, errors.New("missing inherited descriptor")
		}
		h.files[n] = f
	}
	return &h, nil
}

func (h *DaemonHandoff) Restore(sm *SessionManager) error {
	if h == nil {
		return nil
	}
	// The kernel retains our parent PID, but the old Go waiters are gone.
	// Reap private children concurrently so project recovery cannot see
	// a zombie as a second live writer to the same Codex rollout.
	for pid := range h.Plan.Retiring {
		if proc, err := os.FindProcess(pid); err == nil {
			go func() { _, _ = proc.Wait() }()
		}
	}
	waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for pid, identity := range h.Plan.Retiring {
		_ = waitForCodexProcessExit(waitCtx, pid, identity)
	}
	// One child can finish between the last check and exec. Preserve the
	// other live sessions, but withhold the transaction's recovery proof.
	children := maps.Clone(h.Plan.Servers)
	var failures []error
	for pid, identity := range h.Plan.Servers {
		if actual, err := platform.ProcessStartIdentity(pid); err != nil || actual != identity {
			delete(children, pid)
			failures = append(failures, fmt.Errorf("agent process %d changed identity", pid))
		}
	}
	for pid, n := range h.Logs {
		f := h.files[n]
		if f == nil {
			return errors.New("missing diagnostic pipe")
		}
		sm.mu.Lock()
		if sm.inheritedLogs == nil {
			sm.inheritedLogs = make(map[int]*os.File)
		}
		sm.inheritedLogs[pid] = f
		sm.mu.Unlock()
		go func() {
			_, _ = io.Copy(io.Discard, f)
			_ = f.Close()
			sm.mu.Lock()
			delete(sm.inheritedLogs, pid)
			sm.mu.Unlock()
		}()
	}
	for _, entry := range h.Sessions {
		owner := h.Plan.Required[entry.ID]
		if owner.PID > 0 && children[owner.PID] == "" {
			continue
		}
		ps := &ProcessState{SessionID: entry.ID, Agent: owner.Agent, Source: entry.Source, Status: entry.Status,
			ControlMode: entry.ControlMode, CurrentAgent: entry.CurrentAgent,
			Cwd: entry.Cwd, StartedAt: entry.Started, LastActivityAt: entry.Activity, TurnStartedAt: entry.TurnStarted,
			Model: entry.Model, Effort: entry.Effort, Permission: entry.Permission, CodexHomeID: entry.Home, CodexHomeLabel: entry.HomeLabel,
			WorktreeBranch: entry.Branch, WorktreePath: entry.Worktree}
		var ctx context.Context
		switch owner.Kind {
		case "pty":
			proc, err := os.FindProcess(owner.PID)
			if err != nil || h.files[entry.Master] == nil {
				return errors.New("missing PTY owner")
			}
			delete(children, owner.PID)
			ps.PTY, ps.Pid, ps.Cmd = platform.AdoptPTY(h.files[entry.Master]), owner.PID, &exec.Cmd{Process: proc}
			ctx, ps.Cancel = context.WithCancel(context.Background())
			ps.ptyStarting, ps.ptyResumeLine = true, entry.Line
		case "open":
			// Keep the original source and status, even for sessions outside
			// the discovery window. Rediscovering a daemon-owned thread as a
			// terminal would echo the user's last prompt a second time.
			c := sm.ensureOpencode()
			if err := c.ensureStarted(); err != nil {
				failures = append(failures, err)
				continue
			}
			if srv := c.srv(); srv == nil || srv.PID() != owner.PID ||
				entry.ControlMode == protocol.ControlManaged && !c.isManagedSession(entry.ID) {
				failures = append(failures, errors.New("OpenCode ownership changed"))
				continue
			}
			ps.Backend = &serverBackend{coord: c}
		case "zcode":
			if h.Zcode == nil || owner.PID != h.Zcode.PID {
				return errors.New("missing ZCode runtime")
			}
			ps.Backend = &zcodeBackend{coord: sm.ensureZcodeManaged(), binary: h.Zcode.Binary}
			ps.ControlMode = protocol.ControlManaged
		case "print":
			ps.ClaudePrintSession, ps.ClaudePrintStarted = true, entry.PrintStarted
			ps.ClaudePrintEnv = append(os.Environ(), "POCKETCTL_SESSION_ID="+entry.ID)
		case "resume":
			done := make(chan struct{})
			close(done)
			ps.CodexExecDone = done
		default:
			return errors.New("unknown session handoff")
		}
		sm.mu.Lock()
		sm.sessions[entry.ID] = ps
		if ps.Pid > 0 {
			sm.childPids[ps.Pid] = true
		}
		sm.mu.Unlock()
		sm.registerCwd(entry.ID, entry.Cwd)
		if ps.PTY != nil {
			go sm.servePTYSession(ctx, ps, "")
		}
		if b, ok := ps.Backend.(*serverBackend); ok {
			b.coord.startSync(entry.ID, entry.Source != "daemon")
		}
	}
	if z := h.Zcode; z != nil && children[z.PID] != "" {
		proc, err := os.FindProcess(z.PID)
		if err != nil || h.files[z.Input] == nil || h.files[z.Output] == nil || h.files[z.Errors] == nil {
			return errors.New("missing ZCode pipes")
		}
		delete(children, z.PID)
		coord := sm.ensureZcodeManaged()
		coord.mu.Lock()
		coord.binary = z.Binary
		client := connectZcodeProcess(&exec.Cmd{Process: proc}, h.files[z.Input], h.files[z.Output], h.files[z.Errors], z.Cursor)
		coord.client = client
		coord.mu.Unlock()
		go coord.inboundLoop(client)
	}
	// The exec keeps the parent PID. Adopted listeners that are our children
	// still need a waiter. For independent listeners Wait returns ECHILD.
	for pid := range children {
		if proc, err := os.FindProcess(pid); err == nil {
			go func() { _, _ = proc.Wait() }()
		}
	}
	return errors.Join(failures...)
}
