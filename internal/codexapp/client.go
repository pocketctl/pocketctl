package codexapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/gorilla/websocket"
)

var ErrClosed = errors.New("codex app-server connection closed")

// ErrRequestNotWritten marks a canceled request that never reached transport.
var ErrRequestNotWritten = errors.New("codex app-server request not written")

type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("app-server RPC %d: %s", e.Code, e.Message)
}

type Inbound struct {
	ID     *RequestID
	Method string
	Params json.RawMessage
}

type response struct {
	result json.RawMessage
	err    *RPCError
	closed error
}

type Client struct {
	transport messageTransport

	nextID  atomic.Int64
	write   chan struct{}
	mu      sync.Mutex
	pending map[string]chan response
	events  chan Inbound
	done    chan struct{}
	once    sync.Once
}

type messageTransport interface {
	readMessage() ([]byte, error)
	writeMessage(context.Context, []byte) error
	Close() error
}

func NewClient(conn *websocket.Conn) *Client {
	return newClient(websocketTransport{conn})
}

func newClient(transport messageTransport) *Client {
	c := &Client{
		transport: transport, write: make(chan struct{}, 1), pending: make(map[string]chan response),
		events: make(chan Inbound, 128), done: make(chan struct{}),
	}
	go c.readLoop()
	return c
}

func (c *Client) Events() <-chan Inbound { return c.events }
func (c *Client) Done() <-chan struct{}  { return c.done }

func (c *Client) Call(ctx context.Context, method string, params any, result any) error {
	return c.CallWithWriteContext(ctx, ctx, method, params, result)
}

// CallWithWriteContext bounds request delivery separately from waiting for
// an acknowledgement. After writing, cancellation follows the caller.
func (c *Client) CallWithWriteContext(ctx, writeCtx context.Context, method string, params any, result any) error {
	id := numberID(c.nextID.Add(1))
	wait := make(chan response, 1)
	c.mu.Lock()
	c.pending[id.Key()] = wait
	c.mu.Unlock()
	if err := c.writeMessage(writeCtx, map[string]any{"id": id, "method": method, "params": params}); err != nil {
		c.removePending(id.Key())
		return err
	}
	// A peer may close immediately after writing its response. Prefer an
	// already-delivered response over the terminal connection signal.
	select {
	case reply := <-wait:
		return c.decodeResponse(reply, result)
	default:
	}
	select {
	case reply := <-wait:
		return c.decodeResponse(reply, result)
	case <-ctx.Done():
		c.removePending(id.Key())
		return ctx.Err()
	case <-c.done:
		select {
		case reply := <-wait:
			return c.decodeResponse(reply, result)
		default:
		}
		c.removePending(id.Key())
		return ErrClosed
	}
}

func (c *Client) decodeResponse(reply response, result any) error {
	if reply.closed != nil {
		return reply.closed
	}
	if reply.err != nil {
		return reply.err
	}
	if result == nil || len(reply.result) == 0 {
		return nil
	}
	return json.Unmarshal(reply.result, result)
}

func (c *Client) Notify(method string, params any) error {
	return c.writeMessage(context.Background(), map[string]any{"method": method, "params": params})
}

func (c *Client) Respond(id RequestID, result any, rpcErr *RPCError) error {
	message := map[string]any{"id": id}
	if rpcErr != nil {
		message["error"] = rpcErr
	} else {
		message["result"] = result
	}
	return c.writeMessage(context.Background(), message)
}

func (c *Client) Initialize(ctx context.Context, params any, result any) error {
	if err := c.Call(ctx, "initialize", params, result); err != nil {
		return err
	}
	return c.Notify("initialized", map[string]any{})
}

func (c *Client) Close() error {
	err := c.transport.Close()
	c.failAll(ErrClosed)
	return err
}

type writeFenceKey struct{}

// WithWriteFence fences only the single request write. Response waiting keeps
// the original context and is never shortened to the authorization deadline.
func WithWriteFence(ctx context.Context, check func() bool) context.Context {
	return context.WithValue(ctx, writeFenceKey{}, check)
}
func (c *Client) writeMessage(ctx context.Context, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	select {
	case c.write <- struct{}{}:
		defer func() { <-c.write }()
	case <-ctx.Done():
		return errors.Join(ErrRequestNotWritten, ctx.Err())
	case <-c.done:
		return ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return errors.Join(ErrRequestNotWritten, err)
	}
	select {
	case <-c.done:
		return ErrClosed
	default:
	}
	if check, ok := ctx.Value(writeFenceKey{}).(func() bool); ok && (!check() || ctx.Err() != nil) {
		return ErrRequestNotWritten
	}
	if err := c.transport.writeMessage(ctx, raw); err != nil {
		c.failAll(err)
		_ = c.transport.Close()
		return err
	}
	return nil
}

func (c *Client) readLoop() {
	defer close(c.events)
	for {
		raw, err := c.transport.readMessage()
		if err != nil {
			c.failAll(err)
			_ = c.transport.Close()
			return
		}
		var envelope struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
			Error  *RPCError       `json:"error"`
		}
		if json.Unmarshal(raw, &envelope) != nil {
			continue
		}
		var id *RequestID
		if len(envelope.ID) > 0 && string(envelope.ID) != "null" {
			parsed := RequestID{}
			if json.Unmarshal(envelope.ID, &parsed) != nil {
				continue
			}
			id = &parsed
		}
		if envelope.Method != "" {
			select {
			case c.events <- Inbound{ID: id, Method: envelope.Method, Params: envelope.Params}:
			case <-c.done:
				return
			}
			continue
		}
		if id == nil {
			continue
		}
		c.mu.Lock()
		wait := c.pending[id.Key()]
		delete(c.pending, id.Key())
		c.mu.Unlock()
		if wait != nil {
			wait <- response{result: envelope.Result, err: envelope.Error}
		}
	}
}

func (c *Client) removePending(key string) {
	c.mu.Lock()
	delete(c.pending, key)
	c.mu.Unlock()
}

func (c *Client) failAll(err error) {
	c.once.Do(func() {
		c.mu.Lock()
		pending := c.pending
		c.pending = make(map[string]chan response)
		c.mu.Unlock()
		for _, wait := range pending {
			wait <- response{closed: err}
		}
		close(c.done)
	})
}
