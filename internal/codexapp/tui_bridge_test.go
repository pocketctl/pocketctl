//go:build darwin || linux

package codexapp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestTUIBridgeCorrelatesPerSocketAndPreservesDuplexMessages(t *testing.T) {
	for _, tc := range []struct {
		name, path string
		trusted    bool
	}{
		{"trusted-rpc", "/rpc", true}, {"trusted-root", "/?client=tui", true}, {"foreign-peer", "/rpc", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := shortUnixTempDir(t)
			socket := filepath.Join(dir, "tui.sock")
			upstream := filepath.Join(dir, "app.sock")
			listener, err := net.Listen("unix", upstream)
			if err != nil {
				t.Fatal(err)
			}
			upstreamConn := make(chan *websocket.Conn, 1)
			upgrader := websocket.Upgrader{Subprotocols: []string{"app"}}
			srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.RequestURI() != tc.path {
					t.Errorf("path %q", r.URL.RequestURI())
				}
				ws, err := upgrader.Upgrade(w, r, nil)
				if err == nil {
					upstreamConn <- ws
				}
			})}
			go srv.Serve(listener)
			defer srv.Close()
			results := make(chan string, 4)
			bridge, err := StartTUIBridge(socket, "unix://"+upstream, func(pid int) bool {
				if pid != os.Getpid() {
					t.Errorf("kernel peer PID = %d", pid)
				}
				return tc.trusted
			}, func(pid int) func(string, json.RawMessage) func(json.RawMessage) {
				return func(method string, params json.RawMessage) func(json.RawMessage) {
					if method != "turn/start" || string(params) != `{"x":1}` {
						t.Errorf("unexpected request %q %s", method, params)
					}
					return func(raw json.RawMessage) { results <- string(raw) }
				}
			})
			if err != nil {
				t.Fatal(err)
			}
			defer bridge.Close()
			d := websocket.Dialer{Subprotocols: []string{"app"}, NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socket)
			}}
			client, _, err := d.Dial("ws://localhost"+tc.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			if client.Subprotocol() != "app" {
				t.Fatal("lost subprotocol")
			}
			server := <-upstreamConn
			defer server.Close()
			forward := func(src, dst *websocket.Conn, kind int, body string) {
				t.Helper()
				src.SetWriteDeadline(time.Now().Add(3 * time.Second))
				if err := src.WriteMessage(kind, []byte(body)); err != nil {
					t.Fatal(err)
				}
				dst.SetReadDeadline(time.Now().Add(3 * time.Second))
				k, p, err := dst.ReadMessage()
				if err != nil || k != kind || string(p) != body {
					t.Fatalf("forward %d %q -> %d %q %v", kind, body, k, p, err)
				}
			}
			forward(client, server, websocket.TextMessage, `{"id":7,"method":"turn/start","params":{"x":1}}`)
			forward(server, client, websocket.TextMessage, `{"id":7,"method":"approval/request","params":{}}`)
			forward(client, server, websocket.TextMessage, `{"id":7,"result":{"approved":true}}`)
			forward(server, client, websocket.BinaryMessage, "\x00\xff")
			forward(server, client, websocket.TextMessage, `{"method":"turn/started","params":{"turn":{}}}`)
			forward(server, client, websocket.TextMessage, `{"id":7,"result":{"turn":{"id":"native"}}}`)
			forward(client, server, websocket.TextMessage, `{"id":"lost","method":"turn/start","params":{"x":1}}`)
			client.Close()
			bridge.Close()
			if tc.trusted {
				if len(results) != 2 {
					t.Fatalf("callbacks %d", len(results))
				}
				if got := <-results; got != `{"turn":{"id":"native"}}` {
					t.Fatalf("ACK = %s", got)
				}
				if got := <-results; got != "" {
					t.Fatal("disconnect recorded success")
				}
			} else if len(results) != 0 {
				t.Fatal("foreign PID produced proof")
			}
			if _, err := os.Stat(socket); !os.IsNotExist(err) {
				t.Fatal("listener socket still present", err)
			}
		})
	}
}

func TestTUIBridgeStreamsOversizedMessagesAndIsolatesObservers(t *testing.T) {
	dir := shortUnixTempDir(t)
	upstream, socket := filepath.Join(dir, "up"), filepath.Join(dir, "tui")
	ln, err := net.Listen("unix", upstream)
	if err != nil {
		t.Fatal(err)
	}
	upstreamConn := make(chan *websocket.Conn, 1)
	upgrader := websocket.Upgrader{}
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, err := upgrader.Upgrade(w, r, nil); err == nil {
			upstreamConn <- c
		}
	})}
	go srv.Serve(ln)
	defer srv.Close()
	results := make(chan string, 8)
	fence := make(chan string, 8)
	bridge, err := StartTUIBridge(socket, upstream, func(pid int) bool { return pid == os.Getpid() }, func(int) func(string, json.RawMessage) func(json.RawMessage) {
		return func(method string, _ json.RawMessage) func(json.RawMessage) {
			if method == TUIObservationLost {
				fence <- "begin"
				return func(json.RawMessage) { fence <- "end" }
			}
			return func(r json.RawMessage) { results <- string(r) }
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()
	dial := func() (*websocket.Conn, *websocket.Conn) {
		t.Helper()
		d := websocket.Dialer{NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}
		c, _, err := d.Dial("ws://localhost/rpc", nil)
		if err != nil {
			t.Fatal(err)
		}
		s := <-upstreamConn
		for _, ws := range []*websocket.Conn{c, s} {
			ws.SetReadDeadline(time.Now().Add(10 * time.Second))
			ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			t.Cleanup(func() { ws.Close() })
		}
		return c, s
	}
	client, server := dial()
	other, otherServer := dial()
	forward := func(src, dst *websocket.Conn, msg string) {
		t.Helper()
		if err := src.WriteMessage(websocket.TextMessage, []byte(msg)); err != nil {
			t.Fatal(err)
		}
		k, p, err := dst.ReadMessage()
		if err != nil || k != websocket.TextMessage || string(p) != msg {
			t.Fatalf("short message changed: kind=%d err=%v", k, err)
		}
	}
	request := func(id int) string { return fmt.Sprintf(`{"method":"turn/start","params":{},"id":%d}`, id) }
	ack := func(id int) string { return fmt.Sprintf(`{"id":%d,"result":{"turn":{"id":"native"}}}`, id) }

	// Block the sender before the final fragment. The receiver must already
	// have actual payload bytes, not merely an upgraded connection.
	checkFence := func(want string) {
		t.Helper()
		select {
		case got := <-fence:
			if got != want {
				t.Fatalf("fence = %q, want %q", got, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("missing fence %s", want)
		}
	}
	stream := func(src, dst *websocket.Conn, head, tail string, expectFence bool) {
		t.Helper()
		allowEOF := make(chan struct{})
		defer close(allowEOF)
		release := make(chan struct{})
		payload := head + strings.Repeat("x", 2*maxTUIObservedMessage)
		written := make(chan error, 1)
		go func() {
			w, e := src.NextWriter(websocket.TextMessage)
			if e == nil {
				_, e = w.Write([]byte(payload))
			}
			if e == nil {
				select {
				case <-release:
				case <-allowEOF:
					return
				}
				_, e = w.Write([]byte(tail))
				if e == nil {
					e = w.Close()
				}
			}
			written <- e
		}()
		kind, r, err := dst.NextReader()
		if err != nil || kind != websocket.TextMessage {
			t.Fatalf("stream start: kind=%d err=%v", kind, err)
		}
		first := make([]byte, 4096)
		if _, err = io.ReadFull(r, first); err != nil {
			t.Fatal(err)
		}
		if expectFence {
			select {
			case got := <-fence:
				if got != "begin" {
					t.Fatal("unexpected fence", got)
				}
			default:
				t.Fatal("stream reached upstream before observation loss fence")
			}
			select {
			case got := <-fence:
				t.Fatal("premature fence", got)
			default:
			}
		}
		close(release)
		rest, err := io.ReadAll(r)
		if err != nil || string(first)+string(rest) != payload+tail {
			t.Fatalf("streamed message changed: err=%v", err)
		}
		if err := <-written; err != nil {
			t.Fatal(err)
		}
	}
	awaitResult := func(want string) {
		t.Helper()
		select {
		case got := <-results:
			if got != want {
				t.Fatalf("result = %q want %q", got, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("missing completion")
		}
	}

	forward(client, server, request(1))
	forward(other, otherServer, request(1))
	stream(server, client, `{"id":1,"result":{"history":"`, `"}}`, false)
	awaitResult("") // no proof from an oversized result
	forward(client, server, request(2))
	forward(server, client, ack(2))
	awaitResult(`{"turn":{"id":"native"}}`)

	forward(client, server, request(3))
	stream(client, server, `{"method":"turn/start","params":{"text":"`, `"},"id":3}`, true)
	checkFence("end")
	awaitResult("") // the uninspectable request could have reused id 3
	forward(server, client, ack(3))
	forward(client, server, request(4))
	forward(server, client, ack(4))
	checkFence("begin")
	checkFence("end")
	forward(otherServer, other, ack(1))
	awaitResult(`{"turn":{"id":"native"}}`)
	bridge.Close()
	if len(results) != 0 {
		t.Fatal("unexpected extra proof")
	}
}
