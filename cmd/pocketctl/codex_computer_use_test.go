package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestComputerUseCLI(t *testing.T) {
	for _, mode := range []string{"report", "blocked", "create", "uncertain", "detached"} {
		t.Run(mode, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				up := websocket.Upgrader{}
				c, err := up.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer c.Close()
				var check map[string]string
				if err := c.ReadJSON(&check); err != nil || check["type"] != "computer_use_check" || check["session_id"] != "original" {
					t.Errorf("missing check: %v", err)
					return
				}
				report := map[string]any{"generation": "9007199254740993", "origin": "project", "last": "desktop_pipe_failed", "plugin": "ready", "can_retry": mode == "create" || mode == "uncertain", "page": "private"}
				event := map[string]any{"type": "computer_use_report", "request_id": check["request_id"], "session_id": "wrong", "computer_use_report": report}
				_ = c.WriteJSON(event)
				if mode == "detached" {
					delete(event, "computer_use_report")
					event["reason"] = "runtime_not_attached"
				}
				event["session_id"] = "original"
				_ = c.WriteJSON(event)
				var retry map[string]string
				err = c.ReadJSON(&retry)
				if mode != "create" && mode != "uncertain" {
					if err == nil {
						t.Error("unexpected retry")
					}
					return
				}
				if err != nil || retry["type"] != "computer_use_retry" || retry["session_id"] != "original" || retry["generation"] != "9007199254740993" || len(retry) != 4 || retry["request_id"] == check["request_id"] {
					t.Errorf("invalid retry %v: %v", retry, err)
					return
				}
				if mode == "uncertain" {
					_ = c.WriteJSON(map[string]any{"type": "session_create_failed", "request_id": retry["request_id"], "reason": "native_session_create_uncertain"})
					return
				}
				_ = c.WriteJSON(map[string]any{"type": "session_created", "request_id": retry["request_id"], "session_id": "next"})
			}))
			defer srv.Close()
			var out bytes.Buffer
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			err := codexComputerUseCommand(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), "test", "original", mode != "report", &out)
			if mode == "uncertain" {
				if err == nil || !strings.Contains(err.Error(), "unknown") || out.Len() != 0 {
					t.Fatal("missing uncertainty warning")
				}
				return
			}
			if mode == "detached" {
				if err == nil || !strings.Contains(err.Error(), "no attached runtime") || out.Len() != 0 {
					t.Fatalf("not attached: %v", err)
				}
				return
			}
			if mode == "blocked" {
				if err == nil {
					t.Error("allowed unexpected retry")
				}
				return
			}
			if err != nil || !json.Valid(out.Bytes()) || strings.Contains(out.String(), "private") || strings.Contains(out.String(), "original") {
				t.Fatalf("output %s err %v", out.String(), err)
			}
			if mode == "report" && !strings.Contains(out.String(), "9007199254740993") || mode == "create" && !strings.Contains(out.String(), "next") {
				t.Fatal(out.String())
			}
		})
	}
}
