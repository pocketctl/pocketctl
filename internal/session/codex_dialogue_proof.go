package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
)

// A shared app-server ACK authenticates one input. Its native clientId and a
// full, completed turn inventory are needed before certifying any output.
type codexDialogueInput struct {
	scope                            string
	recorded                         time.Time
	root                             *protocol.MemorySourceProvenance
	nativeTurn, clientID, promptHash string
	generation                       uint64
	ambiguous                        bool
	requestID                        string
	uncertain                        bool
	restored                         bool
	seen                             bool
	terminalAt                       time.Time
	certificateID                    string
	durableCertificate               bool
	guardTUIEpoch                    bool
	tuiEpoch                         string // durable observation continuity at request time
	tuiItem                          string // exact native record carrying the TUI ACK
	tuiInput                         bool   // only the authenticated live TUI connection can bind a native item
}

// Decode only metadata and the two dialogue messages. Tool output and file diffs
// in the full native history are not needed by the attestation.
type codexCommandAction struct {
	Type    string `json:"type"`
	Path    string `json:"path"`
	Command string `json:"command"`
}
type codexDialogueFile struct {
	Kind     codexFileChangeKind `json:"kind"`
	MovePath string              `json:"movePath,omitempty"`
	Path     string              `json:"path"`
}
type codexDialogueItem struct {
	Changes        []codexDialogueFile  `json:"changes"`
	ID             string               `json:"id"`
	ClientID       string               `json:"clientId"`
	Type           string               `json:"type"`
	Phase          string               `json:"phase"`
	Text           string               `json:"text"`
	Content        json.RawMessage      `json:"content"`
	Command        string               `json:"command"`
	CommandActions []codexCommandAction `json:"commandActions"`
	PluginID       string               `json:"pluginId"`
	ScriptPath     string               `json:"scriptPath"`
	Source         string               `json:"source"`
}
type codexDialogueTurn struct {
	ID     string              `json:"id"`
	Status string              `json:"status"`
	View   string              `json:"itemsView"`
	Items  []codexDialogueItem `json:"items"`
}

func dialogueSHA(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

type codexDialogueKey struct{ thread, turn string }

func (c *codexCoordinator) rememberDialogueInputLocked(in UserMessageInput, nativeTurn, logicalTurn, prompt string) {
	if c.dialogueInputs == nil {
		c.dialogueInputs = make(map[codexDialogueKey]codexDialogueInput)
	}
	key := codexDialogueKey{thread: in.SessionID, turn: nativeTurn}
	root := memoryInputProvenance(in, logicalTurn, "codex")
	if previous, ok := c.dialogueInputs[key]; ok && previous.generation == c.generation {
		if root == nil || previous.root.EventID != root.EventID || previous.promptHash != dialogueSHA(prompt) {
			previous.ambiguous = true
			c.dialogueInputs[key] = previous
		}
		return
	}
	if root == nil {
		return
	}
	if len(c.dialogueInputs) >= 512 {
		// Abandoned sessions may never publish a terminal notification.
		var oldest codexDialogueKey
		for id, entry := range c.dialogueInputs {
			if oldest.thread == "" || entry.recorded.Before(c.dialogueInputs[oldest].recorded) {
				oldest = id
			}
		}
		delete(c.dialogueInputs, oldest)
	}
	ambiguous := false
	for other, entry := range c.dialogueInputs {
		if other != key && entry.generation == c.generation && entry.root.EventID == root.EventID {
			entry.ambiguous = true
			c.dialogueInputs[other] = entry
			ambiguous = true
		}
	}
	c.dialogueInputs[key] = codexDialogueInput{scope: c.dialogueInputScopeLocked(in, nativeTurn), ambiguous: ambiguous, recorded: time.Now(), root: root, nativeTurn: nativeTurn, requestID: in.RequestID, clientID: in.MsgID, promptHash: dialogueSHA(prompt), generation: c.generation}
}

// Accept simple native inspections only. A parsed subcommand cannot vouch
// for a pipeline, shell expansion, plugin, script, or an invocation of a skill.
var plainInspection = regexp.MustCompile(`^(cat|head|tail|ls|pwd|rg)($| [a-zA-Z0-9_./ :,-]+$)`)

var skillFile = regexp.MustCompile(`(?i)(^|[/\\[:space:]])(SKILL\.md($|[[:space:]])|\.(codex|claude)[/\\]skills[/\\])`)

func dialogueInspection(item *codexDialogueItem) bool {
	if (item.Source != "" && item.Source != "agent" && item.Source != "unifiedExecStartup") || item.PluginID != "" || item.ScriptPath != "" || len(item.CommandActions) != 1 || !plainInspection.MatchString(item.Command) {
		return false
	}
	a := item.CommandActions[0]
	if a.Command != item.Command || skillFile.MatchString(a.Path+" "+item.Command) {
		return false
	}
	// rg can start an external processor through flags or configuration.
	if strings.HasPrefix(item.Command, "rg ") && item.Command != "rg --files" {
		return false
	}
	return a.Type == "read" || a.Type == "listFiles" || a.Type == "search"
}

func (in codexDialogueInput) certify(t codexDialogueTurn) (*protocol.MemorySourceProvenance, string) {
	if t.ID != in.nativeTurn || t.Status != "completed" || t.View != "full" || len(t.Items) < 2 || len(t.Items) > 4096 {
		return nil, "codex_inventory_incomplete"
	}
	var user, answer *codexDialogueItem
	seen := make(map[string]bool, len(t.Items))
	for i := range t.Items {
		item := &t.Items[i]
		if item.ID == "" || seen[item.ID] {
			return nil, "codex_inventory_incomplete"
		}
		seen[item.ID] = true
		switch item.Type {
		case "userMessage":
			if i != 0 || item.ClientID != in.clientID {
				return nil, "codex_input_unconfirmed"
			}
			var parts []codexUserInput
			if json.Unmarshal(item.Content, &parts) != nil || len(parts) != 1 || parts[0].Type != "text" || parts[0].Role != "" || parts[0].Tag != "" || dialogueSHA(parts[0].Text) != in.promptHash {
				return nil, "codex_input_unconfirmed"
			}
			user = item
		case "agentMessage":
			if item.Phase == "commentary" {
				continue
			}
			if item.Phase != "final_answer" || i != len(t.Items)-1 || item.Text == "" {
				return nil, "codex_final_unconfirmed"
			}
			answer = item
		case "commandExecution":
			if !dialogueInspection(item) {
				return nil, "codex_operation_unverified"
			}
		case "fileChange":
			if len(item.Changes) == 0 || item.PluginID != "" {
				return nil, "codex_operation_unverified"
			}
			for _, change := range item.Changes {
				if change.Kind.Type != "add" && change.Kind.Type != "update" && change.Kind.Type != "delete" {
					return nil, "codex_operation_unverified"
				}
				if change.Path == "" || skillFile.MatchString(change.Path) || skillFile.MatchString(change.MovePath) || skillFile.MatchString(change.Kind.MovePath) {
					return nil, "codex_operation_unverified"
				}
			}
		case "reasoning", "plan":
		default:
			// Delegation, other tools, compaction, and future item types
			// need their own causal evidence. The text-only proof cannot cover them.
			return nil, "codex_operation_unverified"
		}
	}
	if in.uncertain {
		return nil, "dispatch_unconfirmed"
	}
	if user == nil || in.ambiguous {
		return nil, "codex_input_unconfirmed"
	}
	if answer == nil || answer.ID == user.ID {
		return nil, "codex_final_unconfirmed"
	}
	root := in.root
	invocation := "dialogue:" + dialogueSHA(user.ID)
	identity := dialogueSHA(strings.Join([]string{root.SessionID, root.TurnID, root.EventID, invocation, in.promptHash, dialogueSHA(answer.ID), dialogueSHA(answer.Text)}, "\x00"))
	return &protocol.MemorySourceProvenance{
		SourcePath: "managed_dispatch", AcceptedInputEventID: root.EventID,
		Version: 1, Producer: "codex", SessionID: root.SessionID, TurnID: root.TurnID,
		EventID: "codex-dialogue-v1:" + identity, Sequence: "1", InvocationID: invocation,
		ParentInvocationID: root.InvocationID, SourceRole: "system", SkillState: "non_skill",
		LineageComplete: true, DerivedFromEventIDs: []string{root.EventID},
	}, ""
}

func (c *codexCoordinator) completedDialogueReceipt(generation uint64, thread string, raw json.RawMessage) *protocol.MemorySourceProvenance {
	p, _ := c.completedDialogueReceiptAt(generation, thread, raw, false, time.Now())
	return p
}

func (c *codexCoordinator) completedDialogueReceiptAt(generation uint64, thread string, raw json.RawMessage, historical bool, received time.Time) (*protocol.MemorySourceProvenance, time.Time) {
	var params struct {
		ThreadID string `json:"threadId"`
		Turn     struct {
			ID     string `json:"id"`
			Status string `json:"status"`
		} `json:"turn"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID != thread || params.Turn.ID == "" {
		return nil, time.Time{}
	}
	var unconfirmed string
	if !historical && c.sm != nil {
		c.waitTUIRequest(generation, thread)
		unconfirmed = c.sm.waitMemoryCodexDispatch(thread)
	}
	key := codexDialogueKey{thread: thread, turn: params.Turn.ID}
	c.mu.Lock()
	in, ok := c.dialogueInputs[key]
	if !ok || in.seen || historical && !in.restored && !in.tuiInput || in.generation != generation || c.generation != generation || c.runtime == nil {
		c.mu.Unlock()
		return nil, time.Time{}
	}
	if !in.recorded.Add(codexDispatchHandoffTTL).After(time.Now()) || in.scope != "" && in.scope != c.dialogueScopeLocked() || params.Turn.Status != "completed" || in.root.EventID == unconfirmed {
		delete(c.dialogueInputs, key)
		c.persistDialogueResolutionLocked()
		c.mu.Unlock()
		slog.Info("Codex dispatch handoff invalidated", "session_id", thread, "native_turn", params.Turn.ID, "reason", "expired_scope_changed_or_unconfirmed")
		return nil, time.Time{}
	}
	client := c.runtime.Client
	c.mu.Unlock()
	if in.tuiInput && (c.classifyAdmission(thread) != codexAdmissionUserThread || c.isCodexObserverOrSubagent(thread)) {
		return nil, time.Time{}
	}
	if in.restored && !c.recoveredDialogueThread(thread) {
		return nil, time.Time{}
	}
	// No inventory is decoded for observer-only completions.
	var full struct {
		Turn codexDialogueTurn `json:"turn"`
	}
	if json.Unmarshal(raw, &full) != nil {
		full.Turn = codexDialogueTurn{ID: params.Turn.ID}
	}
	t := full.Turn
	reason := ""
	if !historical && (t.View != "full" || len(t.Items) == 0) {
		t, reason = readCompletedDialogueTurn(client, thread, t.ID)
	}
	var proof *protocol.MemorySourceProvenance
	if reason == "" {
		proof, reason = in.certify(t)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	latest, ok := c.dialogueInputs[key]
	if !ok || latest.seen || latest.generation != generation || latest.root.EventID != in.root.EventID || c.generation != generation || c.runtime == nil || c.runtime.Client != client {
		return nil, time.Time{}
	}
	if latest.scope != "" && latest.scope != c.dialogueScopeLocked() {
		return nil, time.Time{}
	}
	in = latest
	// A steer may have entered the native writer while we read its inventory.
	if in.uncertain || !c.tuiEpochCurrentLocked(in) {
		in.uncertain = true
		proof, reason = nil, "dispatch_unconfirmed"
	} else if in.ambiguous {
		proof, reason = nil, "codex_input_unconfirmed"
	}
	if proof != nil {
		if in.certificateID != "" && in.certificateID != proof.EventID {
			slog.Warn("Codex dispatch handoff invalidated", "reason", "changed_terminal_inventory")
			return nil, time.Time{}
		}
		if in.scope == "" {
			delete(c.dialogueInputs, key)
			return proof, received
		}
		if in.certificateID == "" && !historical {
			in.terminalAt = received.UTC()
			if in.terminalAt.Before(in.recorded) {
				in.terminalAt = in.recorded.UTC()
			}
		}
		// Remember the first transport timestamp for exact replay. The stored
		// fingerprint can reject a changed history, never authorize a certificate.
		in.certificateID = proof.EventID
		c.dialogueInputs[key] = in
		if !in.durableCertificate {
			if err := c.persistDialoguePinLocked(key, in); err != nil {
				// Keep the first fingerprint for an exact retry. The normal lifecycle
				// event proceeds with unknown provenance when persistence fails.
				slog.Warn("Codex dialogue certificate withheld", "session_id", thread, "native_turn", key.turn, "error", err)
				return nil, time.Time{}
			}
			in.durableCertificate = true
		}
		in.seen = true
		c.dialogueInputs[key] = in
		return proof, in.terminalAt
	}

	if in.certificateID != "" {
		return nil, time.Time{}
	}
	delete(c.dialogueInputs, key)
	c.persistDialogueResolutionLocked()

	ev := protocol.DaemonEvent{Type: protocol.EventTypeTurnStatus, SessionID: thread, TurnID: in.root.TurnID,
		EventID: turn.StatusEventID(in.root.TurnID, protocol.TurnStateCompleted)}
	stampUnknownMemorySource(&ev, "codex")
	p := ev.MemorySource
	p.SourcePath = "managed_dispatch"
	if !in.ambiguous && !in.uncertain {
		p.AcceptedInputEventID = in.root.EventID
	}
	p.SourceGapReason = reason
	slog.Info("Codex dialogue certificate unavailable", "session_id", thread, "turn_id", p.TurnID, "accepted_input_event_id", p.AcceptedInputEventID, "reason", reason)
	return p, received
}

// Only a full inventory of the exact native turn is eligible. A successor
// may be the newest history entry when the completion notification is read.
func readCompletedDialogueTurn(client codexRuntimeClient, thread, nativeTurn string) (codexDialogueTurn, string) {
	if client == nil {
		return codexDialogueTurn{}, "codex_history_unavailable"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	params := map[string]any{"threadId": thread, "itemsView": "full", "sortDirection": "desc", "limit": 4}
	seen := map[string]bool{}
	for pageIndex := 0; pageIndex < 4; pageIndex++ {
		var page struct {
			Data       []codexDialogueTurn `json:"data"`
			NextCursor string              `json:"nextCursor"`
		}
		if err := client.Call(ctx, "thread/turns/list", params, &page); err != nil {
			return codexDialogueTurn{}, "codex_history_unavailable"
		}
		var found *codexDialogueTurn
		for i := range page.Data {
			if page.Data[i].ID == nativeTurn {
				if found != nil {
					return codexDialogueTurn{}, "codex_inventory_incomplete"
				}
				found = &page.Data[i]
			}
		}
		if found != nil {
			return *found, ""
		}
		if page.NextCursor == "" || seen[page.NextCursor] {
			break
		}
		seen[page.NextCursor] = true
		params["cursor"] = page.NextCursor
	}
	return codexDialogueTurn{}, "codex_history_unavailable"
}

// A prior turn may complete after a successor starts, or while the daemon is
// down. Publish only its authenticated terminal, never an "idle" transition
// for the current session. Preserve the original transport timestamp on retry.
func attachCodexDialogueTerminal(events []protocol.DaemonEvent, p *codexProjection, raw json.RawMessage, proof *protocol.MemorySourceProvenance, at time.Time) []protocol.DaemonEvent {
	for i := range events {
		e := &events[i]
		if e.Type == protocol.EventTypeTurnStatus && e.TurnStatus == protocol.TurnStateCompleted && e.SessionID == proof.SessionID && e.TurnID == proof.TurnID {
			e.MemorySource = proof
			if !at.IsZero() {
				e.LastActivityAt = at.UTC().Format(time.RFC3339Nano)
			} else {
				e.Resync = true
			}
			return events
		}
	}
	var params struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if json.Unmarshal(raw, &params) != nil || params.Turn.ID == "" || logicalCodexTurnID(proof.SessionID, params.Turn.ID) != proof.TurnID {
		return events
	}
	e := p.turnStatusEvent(proof.SessionID, params.Turn.ID, protocol.TurnStateCompleted, "native:completed")
	e.MemorySource = proof
	if !at.IsZero() {
		e.LastActivityAt = at.UTC().Format(time.RFC3339Nano)
	} else {
		e.Resync = true
	}
	e.Resync = true
	return append(events, e)
}
