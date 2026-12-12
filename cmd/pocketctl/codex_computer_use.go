package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func runCodexComputerUse(parent context.Context, args []string, out io.Writer) error {
	const usage = "pocketctl agent codex computer-use <session-id> [--new-runtime]"
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Fprintln(out, usage)
		fmt.Fprintln(out, "Print a redacted report. --new-runtime explicitly requests a new empty managed session in the same workspace and account after a confirmed runtime failure. No prompt or permissions are copied.")
		return nil
	}
	if len(args) < 1 || len(args) > 2 || strings.TrimSpace(args[0]) == "" || strings.HasPrefix(args[0], "-") || len(args) == 2 && args[1] != "--new-runtime" {
		return errors.New(usage)
	}
	relay, token, _, err := config.LoadAuth()
	if err != nil || token == "" || relay == "" {
		return errors.New("sign in with pocketctl login first")
	}
	ctx, cancel := context.WithTimeout(parent, 55*time.Second)
	defer cancel()
	return codexComputerUseCommand(ctx, relay, token, args[0], len(args) == 2, out)
}

func codexComputerUseCommand(ctx context.Context, relay, token, id string, recoverRuntime bool, out io.Writer) error {
	conn, err := openCodexRelay(ctx, relay, token)
	if err != nil {
		return errors.New("cannot connect to Relay")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	request := uuid.NewString()
	_ = conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
	_ = conn.SetReadDeadline(time.Now().Add(12 * time.Second))
	if conn.WriteJSON(map[string]string{"type": "computer_use_check", "request_id": request, "session_id": id}) != nil {
		return errors.New("could not request diagnostics")
	}
	sent := false
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			if sent {
				return errors.New("creation outcome unknown. Check the session list before retrying")
			}
			return errors.New("diagnostics unavailable. Check host connectivity and version")
		}
		var e struct {
			Type    string
			Reason  string
			Request string                      `json:"request_id"`
			ID      string                      `json:"session_id"`
			Report  *protocol.ComputerUseReport `json:"computer_use_report"`
		}
		if json.Unmarshal(data, &e) != nil || e.Request != request {
			continue
		}
		switch e.Type {
		case "error", "session_create_failed":
			if sent && e.Reason == "native_session_create_uncertain" {
				return errors.New("creation outcome unknown. Check the session list before retrying")
			}
			return errors.New("request declined. Recheck the original managed session and quota")
		case "session_created":
			if sent && e.ID != "" && e.ID != id {
				return json.NewEncoder(out).Encode(map[string]string{"session_id": e.ID})
			}
		case "computer_use_report":
			if sent || e.ID != id {
				continue
			}
			if e.Report == nil {
				switch e.Reason {
				case "runtime_not_attached":
					return errors.New("this session has no attached runtime. Recheck after the session resumes")
				case "busy":
					return errors.New("host diagnostics busy. Try again shortly")
				case "daemon_offline":
					return errors.New("host offline. Recheck after it reconnects")
				}
				return errors.New("diagnostics unavailable. Check host connectivity and version")
			}
			if !recoverRuntime {
				return json.NewEncoder(out).Encode(e.Report)
			}
			if !e.Report.CanRetry {
				return errors.New("no eligible runtime failure. The original session was kept")
			}
			sent = true
			request = uuid.NewString()
			_ = conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
			_ = conn.SetReadDeadline(time.Now().Add(40 * time.Second))
			if conn.WriteJSON(map[string]string{"type": "computer_use_retry", "request_id": request, "session_id": id, "generation": e.Report.Generation}) != nil {
				return errors.New("creation outcome unknown. Check the session list before retrying")
			}
		}
	}
}
