package codexapp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type bridgePeerKey struct{}

// TUIBridge owns a Unix listener and all of its in-flight WebSocket connections.
type TUIBridge struct {
	srv      *http.Server
	cancel   context.CancelFunc
	listener net.Listener
	mu       sync.Mutex
	closed   bool
	clients  sync.WaitGroup
}

// StartTUIBridge creates a forwarding socket in a caller-owned private directory.
// Only an authorized kernel peer PID gets an observer. A wrapper process or
// unsupported OS can still use the native TUI without attributing any turns.
// Observers run synchronously in wire order and must not close the bridge.
func StartTUIBridge(socketPath, upstream string, authorize func(int) bool, newObserver func(int) func(string, json.RawMessage) func(json.RawMessage)) (*TUIBridge, error) {
	upstream = strings.TrimPrefix(upstream, "unix://")
	if authorize == nil || upstream == "" || upstream == socketPath {
		return nil, errors.New("invalid Codex TUI bridge configuration")
	}
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(socketPath, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	b := &TUIBridge{cancel: cancel, listener: ln}
	dialer := net.Dialer{}
	b.srv = &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, bridgePeerKey{}, tuiPeerPID(c))
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			pid, _ := r.Context().Value(bridgePeerKey{}).(int)
			if !websocket.IsWebSocketUpgrade(r) {
				http.Error(w, "WebSocket upgrade required", http.StatusBadRequest)
				return
			}
			b.mu.Lock()
			if b.closed {
				b.mu.Unlock()
				return
			}
			b.clients.Add(1)
			b.mu.Unlock()
			defer b.clients.Done()
			u := url.URL{Scheme: "ws", Host: "localhost", Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery}
			d := websocket.Dialer{HandshakeTimeout: 10 * time.Second, Subprotocols: websocket.Subprotocols(r), NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", upstream)
			}}
			server, response, err := d.DialContext(r.Context(), u.String(), bridgeUpgradeHeaders(r))
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				http.Error(w, "upstream unavailable", http.StatusBadGateway)
				return
			}
			defer server.Close()
			up := websocket.Upgrader{}
			headers := http.Header{}
			if protocol := server.Subprotocol(); protocol != "" {
				headers.Set("Sec-Websocket-Protocol", protocol)
			}
			client, err := up.Upgrade(w, r, headers)
			if err != nil {
				return
			}
			defer client.Close()
			stop := context.AfterFunc(ctx, func() { client.Close(); server.Close() })
			defer stop()
			var onRequest func(string, json.RawMessage) func(json.RawMessage)
			if newObserver != nil && pid > 0 && authorize(pid) {
				onRequest = newObserver(pid)
			}
			bridgeTUIMessages(client, server, onRequest)
		}),
	}
	go b.srv.Serve(ln)
	return b, nil
}

// Keep application headers such as authorization while letting the WebSocket
// library independently negotiate the transport on either side.
func bridgeUpgradeHeaders(r *http.Request) http.Header {
	headers := r.Header.Clone()
	for _, line := range headers.Values("Connection") {
		for _, token := range strings.Split(line, ",") {
			headers.Del(strings.TrimSpace(token))
		}
	}
	for _, key := range []string{"Connection", "Upgrade", "Keep-Alive", "Proxy-Connection", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Protocol", "Sec-WebSocket-Extensions"} {
		headers.Del(key)
	}
	headers.Set("Host", r.Host)
	return headers
}

func (b *TUIBridge) Close() error {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	b.cancel()
	err := b.srv.Close()
	// Serve may not yet have registered the listener.
	b.listener.Close()
	b.clients.Wait()
	return err
}

func bridgeTUIMessages(client, server *websocket.Conn, onRequest func(string, json.RawMessage) func(json.RawMessage)) {
	tracker := newTUITracker(onRequest)
	defer tracker.disable()
	var wg sync.WaitGroup
	forward := func(src, dst *websocket.Conn, fromTUI bool) {
		defer wg.Done()
		defer src.Close()
		defer dst.Close()
		control := func(kind int) func(string) error {
			return func(msg string) error { return dst.WriteControl(kind, []byte(msg), time.Now().Add(5*time.Second)) }
		}
		src.SetPingHandler(control(websocket.PingMessage))
		src.SetPongHandler(control(websocket.PongMessage))
		src.SetCloseHandler(func(code int, msg string) error {
			return dst.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, msg), time.Now().Add(5*time.Second))
		})
		for {
			kind, reader, err := src.NextReader()
			if err != nil || forwardTUIMessage(dst, tracker, fromTUI, kind, reader) != nil {
				return
			}
		}
	}
	wg.Add(2)
	go forward(client, server, true)
	go forward(server, client, false)
	wg.Wait()
}

// Inspection is optional. Large history, tool output and binary payloads keep
// their WebSocket message boundaries and can flow without waiting for EOF.
const maxTUIObservedMessage = 256 << 10

func forwardTUIMessage(dst *websocket.Conn, tracker *tuiTracker, fromTUI bool, kind int, reader io.Reader) error {
	if kind != websocket.TextMessage {
		if fromTUI {
			// A future client protocol might multiplex request IDs in binary data.
			if done := tracker.opaque(); done != nil {
				defer done(nil)
			}
		}
		return streamTUIMessage(dst, kind, reader)
	}
	if !tracker.shouldInspect(fromTUI) {
		return streamTUIMessage(dst, kind, reader)
	}
	prefix, err := io.ReadAll(io.LimitReader(reader, maxTUIObservedMessage+1))
	if err != nil {
		return err
	}
	if len(prefix) > maxTUIObservedMessage {
		if fromTUI {
			// We cannot identify all potentially reused request IDs.
			if done := tracker.opaque(); done != nil {
				defer done(nil)
			}
		} else {
			// An unreadable ACK may settle any pending request. Their IDs remain
			// tombstoned; distinct future requests can still be observed.
			tracker.cancelPending()
		}
		return streamTUIMessage(dst, kind, io.MultiReader(bytes.NewReader(prefix), reader))
	}
	if fromTUI {
		if done := tracker.request(prefix); done != nil {
			defer done(nil)
		}
		return dst.WriteMessage(kind, prefix)
	}
	return tracker.forwardResponse(prefix, func() error { return dst.WriteMessage(kind, prefix) })
}

func streamTUIMessage(dst *websocket.Conn, kind int, src io.Reader) error {
	writer, err := dst.NextWriter(kind)
	if err != nil {
		return err
	}
	if _, err := io.Copy(writer, src); err != nil {
		// The caller closes both connections. Do not finalize a partial message.
		return err
	}
	return writer.Close()
}

// PeerPID returns the kernel-supplied process ID of a connected local Unix peer.
func PeerPID(conn net.Conn) (int, error) {
	if pid := tuiPeerPID(conn); pid > 0 {
		return pid, nil
	}
	return 0, errors.New("Unix peer PID unavailable")
}
