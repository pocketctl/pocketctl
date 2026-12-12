package session

import (
	"encoding/hex"
	"errors"
	"log/slog"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Limit a single handoff to <100 KiB even with maximum-length identifiers.
// Only the newest native ACKs can be carried into another daemon process.
const codexDispatchHandoffLimit = 48
const codexDispatchHandoffTTL = 24 * time.Hour

var dispatchIdentifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$`)

// SetMemoryDispatchOwner is called once before starting native transports.
// An unauthenticated startup cannot restore a prior account's dispatches.
func (sm *SessionManager) SetMemoryDispatchOwner(relay, account, host string) {
	sm.memoryDispatchOwner = ""
	if relay != "" && account != "" && host != "" {
		sm.memoryDispatchOwner = dialogueSHA(strings.Join([]string{relay, account, host}, "\x00"))
	}
}

func (c *codexCoordinator) dialogueScopeLocked() string {
	r := c.runtime
	if c.sm == nil || c.sm.memoryDispatchOwner == "" || r == nil || r.PrivateStdio || r.PID <= 0 || r.ProcessStartIdentity == "" || r.Endpoint == "" || r.RemoteURI == "" || c.generation == 0 {
		return ""
	}
	return dialogueSHA(strings.Join([]string{c.sm.memoryDispatchOwner, c.codexHomeID, c.codexHome, c.codexHomeLabel, c.projectCwd, c.binary, c.version, c.schemaHash,
		strconv.FormatUint(c.generation, 10), strconv.Itoa(r.PID), r.ProcessStartIdentity, r.ProcessExecutable, r.Endpoint, r.RemoteURI}, "\x00"))
}

func (c *codexCoordinator) dialogueInputScopeLocked(in UserMessageInput, nativeTurn string) string {
	scope := c.dialogueScopeLocked()
	if scope == "" || !dispatchIdentifier.MatchString(in.SessionID) || !dispatchIdentifier.MatchString(nativeTurn) || !dispatchIdentifier.MatchString(in.RequestID) || !dispatchIdentifier.MatchString(in.MsgID) {
		return ""
	}
	if _, adopted := c.adoptedThreads.Load(in.SessionID); adopted {
		return ""
	}
	c.subscribeMu.Lock()
	_, managed := c.managedThreads[in.SessionID]
	c.subscribeMu.Unlock()
	if !managed {
		return ""
	}
	return scope
}

func (c *codexCoordinator) dialogueHandoffLocked(threads []string) *daemon.CodexDispatchHandoff {
	scope := c.dialogueScopeLocked()
	if scope == "" || len(c.dialogueInputs) == 0 {
		return nil
	}
	h := &daemon.CodexDispatchHandoff{Scope: scope}
	now := time.Now()
	for key, in := range c.dialogueInputs {
		if in.scope != "" && in.scope != scope || in.generation != c.generation || !in.recorded.Add(codexDispatchHandoffTTL).After(now) {
			delete(c.dialogueInputs, key)
			continue
		}
		// Account-scoped adoptions have their own revocable writer. They do
		// not participate in ordinary process handoff.
		if in.scope == "" && in.tuiInput && slices.Contains(threads, key.thread) {
			// A terminal can submit its first turn before normal subscription
			// registers its native thread for durable handoff.
			in.scope = scope
			c.dialogueInputs[key] = in
		}
		if in.scope == "" || !slices.Contains(threads, key.thread) {
			continue
		}
		d := daemon.CodexDispatchInput{
			Session: key.thread, NativeTurn: key.turn, RequestID: in.requestID, MessageID: in.clientID, TUI: in.tuiInput, GuardTUIEpoch: in.guardTUIEpoch, TUIEpoch: in.tuiEpoch, TUIItem: in.tuiItem,
			RootID: in.root.EventID, PromptHash: in.promptHash, AcceptedAt: in.recorded,
			TerminalAt: in.terminalAt, CertificateID: in.certificateID,
		}
		if in.uncertain {
			d.Gap = "dispatch_unconfirmed"
		} else if in.ambiguous {
			d.Gap = "codex_input_unconfirmed"
		}
		h.Inputs = append(h.Inputs, d)
	}
	if len(h.Inputs) == 0 {
		return nil
	}
	sort.Slice(h.Inputs, func(i, j int) bool { return h.Inputs[i].AcceptedAt.After(h.Inputs[j].AcceptedAt) })
	if len(h.Inputs) > codexDispatchHandoffLimit {
		h.Inputs = h.Inputs[:codexDispatchHandoffLimit]
	}
	return h
}

// Called only after adopting a verified live process, restoring its admitted
// threads and matching the configured Codex home. Never hydrate the ordinary
// output causal graph from these ACKs.
func (c *codexCoordinator) restoreDialogueInputsLocked(state *daemon.CodexAppServerState) {
	c.dialogueInputs = nil
	h := state.Dispatch
	if h == nil {
		return
	}
	scope := c.dialogueScopeLocked()
	if scope == "" || scope != h.Scope || len(h.Inputs) > codexDispatchHandoffLimit {
		slog.Info("Codex dispatch handoff invalidated", "reason", "scope_or_runtime_mismatch")
		return
	}
	now := time.Now()
	entries := make(map[codexDialogueKey]codexDialogueInput, len(h.Inputs))
	threads, _, _, _, _ := c.threadStateSnapshot()
	for _, d := range h.Inputs {
		if !dispatchIdentifier.MatchString(d.Session) || !dispatchIdentifier.MatchString(d.NativeTurn) || !dispatchIdentifier.MatchString(d.RequestID) || !dispatchIdentifier.MatchString(d.MessageID) || d.RootID != protocol.MemoryInputEventID(d.Session, d.RequestID, d.MessageID) {
			slog.Warn("Codex dispatch handoff invalidated", "reason", "invalid_identity")
			return
		}
		if d.TUI && (!d.GuardTUIEpoch || d.RequestID != codexTUIRequestID(d.Session, d.NativeTurn, d.MessageID)) || d.TUIItem != "" && (!d.TUI || !dispatchIdentifier.MatchString(d.TUIItem)) {
			return
		}
		if (d.CertificateID == "" && !d.TerminalAt.IsZero()) || d.CertificateID != "" && (!strings.HasPrefix(d.CertificateID, "codex-dialogue-v1:") || len(d.CertificateID) != len("codex-dialogue-v1:")+64 || !d.TerminalAt.IsZero() && d.TerminalAt.Before(d.AcceptedAt) || d.TerminalAt.After(now)) {
			return
		}
		digest, err := hex.DecodeString(d.PromptHash)
		if err != nil || len(digest) != 32 || (d.Gap != "" && d.Gap != "dispatch_unconfirmed" && d.Gap != "codex_input_unconfirmed") {
			return
		}
		if !slices.Contains(threads, d.Session) || d.AcceptedAt.After(now) || !d.AcceptedAt.Add(codexDispatchHandoffTTL).After(now) {
			slog.Info("Codex dispatch handoff invalidated", "reason", "expired_or_unregistered")
			continue
		}
		key := codexDialogueKey{d.Session, d.NativeTurn}
		if _, duplicate := entries[key]; duplicate {
			return
		}
		root := memoryInputProvenance(UserMessageInput{SessionID: d.Session, RequestID: d.RequestID, MsgID: d.MessageID}, logicalCodexTurnID(d.Session, d.NativeTurn), "codex")
		entries[key] = codexDialogueInput{
			scope: scope, recorded: d.AcceptedAt, root: root, nativeTurn: d.NativeTurn, tuiInput: d.TUI, guardTUIEpoch: d.GuardTUIEpoch, tuiEpoch: d.TUIEpoch, tuiItem: d.TUIItem,
			requestID: d.RequestID, clientID: d.MessageID, promptHash: d.PromptHash,
			generation: c.generation, restored: true, uncertain: d.Gap == "dispatch_unconfirmed", ambiguous: d.Gap == "codex_input_unconfirmed",
			terminalAt: d.TerminalAt, certificateID: d.CertificateID, durableCertificate: d.CertificateID != "",
		}
	}
	for key, in := range entries {
		if in.tuiInput {
			c.runtime.rememberTUIClientID(key.thread, in.clientID)
		}
	}
	c.dialogueInputs = entries
}

func (c *codexCoordinator) persistDialogueLocked() error {
	if c.dialogueScopeLocked() == "" {
		return nil
	}
	return c.persistLocked()
}

func (c *codexCoordinator) persistDialogueResolutionLocked() {
	if err := c.persistDialogueLocked(); err != nil {
		slog.Warn("Codex dispatch resolution handoff unavailable", "error", err)
	}
}

func (c *codexCoordinator) recoveredDialogueThread(id string) bool {
	if c.sm == nil || c.isCodexObserverOrSubagent(id) || !c.admissionAllowed(id) || c.classifyAdmission(id) != codexAdmissionUserThread {
		return false
	}
	if _, ok := c.adoptedThreads.Load(id); ok {
		return false
	}
	c.subscribeMu.Lock()
	_, managed := c.managedThreads[id]
	c.subscribeMu.Unlock()
	c.sm.mu.RLock()
	ps := c.sm.sessions[id]
	observer := ps != nil && (ps.Source == "observer" || ps.ControlMode == protocol.ControlLegacyReadOnly || ps.Agent != "" && ps.Agent != "codex")
	c.sm.mu.RUnlock()
	return managed && !observer
}

func (c *codexCoordinator) revokeDialogueThread(id string, generation uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for key, in := range c.dialogueInputs {
		if key.thread == id && in.generation == generation {
			delete(c.dialogueInputs, key)
		}
	}
	// The caller persists removal of ordinary managed threads. Adopted threads
	// are excluded from every durable dispatch handoff.
}

// A successful runtime-state write may omit optional dispatches to preserve its
// size limit. Confirm this specific pin survived before publishing the first
// certificate. Restored pins still require a fresh native certificate above.
func (c *codexCoordinator) persistDialoguePinLocked(key codexDialogueKey, in codexDialogueInput) error {
	if err := c.persistLocked(); err != nil {
		return err
	}
	state, err := c.readState()
	if err != nil {
		return err
	}
	if state.Dispatch != nil && state.Dispatch.Scope == in.scope {
		for _, d := range state.Dispatch.Inputs {
			if d.Session == key.thread && d.NativeTurn == key.turn && d.RootID == in.root.EventID && d.CertificateID == in.certificateID && d.TerminalAt.Equal(in.terminalAt) {
				return nil
			}
		}
	}
	return errors.New("exact dispatch fingerprint was omitted from the durable handoff")
}
