package agentcontrol

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	"github.com/pocketctl/pocketctl/internal/codexapp"
)

// TUIObservation is transient. A dedicated, credential-checked control
// connection associates exactly one JSON-RPC request with its eventual reply.
type TUIObservation struct {
	LeaseID    string          `json:"lease_id"`
	Generation uint64          `json:"generation"`
	PeerPID    int             `json:"peer_pid"`
	PeerBirth  string          `json:"peer_birth"`
	URI        string          `json:"uri"`
	ThreadCWD  string          `json:"thread_cwd,omitempty"`
	Method     string          `json:"method"`
	Params     json.RawMessage `json:"params"`
}

type tuiObserver interface {
	BeginTUIObservation(int, TUIObservation) (func(json.RawMessage), error)
}

func (c Client) beginTUIObservation(observation TUIObservation) func(json.RawMessage) {
	if len(observation.Params) > MaxFrameSize/2 {
		var target struct {
			ThreadID       string `json:"threadId"`
			ExpectedTurnID string `json:"expectedTurnId"`
		}
		if json.Unmarshal(observation.Params, &target) != nil {
			return nil
		}
		observation.Params, _ = json.Marshal(target)
		observation.ThreadCWD = ""
	}
	raw, err := json.Marshal(observation)
	if err != nil {
		return nil
	}
	request := Request{Version: ProtocolVersion, ID: newOperationID(), Method: MethodTUIRequest, Agent: AgentCodex, ClientPID: os.Getpid(), Payload: raw}
	frame, err := json.Marshal(request)
	if err != nil || len(frame) > MaxFrameSize {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	conn, err := c.Dial(ctx, c.SocketPath)
	if err != nil {
		return nil
	}
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	if _, err = conn.Write(append(frame, '\n')); err != nil {
		conn.Close()
		return nil
	}
	var ready Response
	if err = readTUIFrame(conn, &ready); err != nil || ready.ID != request.ID || ready.Error != nil {
		conn.Close()
		return nil
	}
	// The daemon bounds this wait and abandons proof on connection loss.
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	return func(reply json.RawMessage) {
		defer conn.Close()
		if len(reply) == 0 || len(reply) > MaxFrameSize {
			return
		}
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		frame, err := json.Marshal(reply)
		if err != nil {
			return
		}
		if _, err := conn.Write(append(frame, '\n')); err != nil {
			return
		}
		// Bound callback latency while waiting for the daemon to record the ACK.
		var recorded Response
		_ = readTUIFrame(conn, &recorded)
	}
}

func readTUIFrame(conn net.Conn, out any) error {
	b, err := bufio.NewReader(io.LimitReader(conn, MaxFrameSize+2)).ReadBytes('\n')
	if err != nil {
		return err
	}
	if len(b) > MaxFrameSize+1 {
		return fmt.Errorf("oversized TUI observation")
	}
	return json.Unmarshal(b, out)
}

func (s *Server) handleTUIRequest(conn net.Conn, req Request) {
	peer, err := codexapp.PeerPID(conn)
	observer, ok := s.providers[AgentCodex].(tuiObserver)
	var payload TUIObservation
	if err != nil || peer <= 0 || peer != req.ClientPID || !ok || json.Unmarshal(req.Payload, &payload) != nil {
		return
	}
	switch payload.Method {
	case codexapp.TUIObservationLost, "thread/resume", "turn/start", "turn/startIfIdle", "turn/steer", "thread/inject_items", "thread/queue/add", "thread/queue/update":
	default:
		return
	}
	complete, err := observer.BeginTUIObservation(peer, payload)
	if err != nil {
		return
	}
	resp := Response{Version: ProtocolVersion, ID: req.ID}
	s.writeResponse(conn, resp)
	if complete == nil {
		return
	}
	var reply json.RawMessage
	stop := context.AfterFunc(s.ctx, func() { _ = conn.Close() })
	defer stop()
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	if err := readTUIFrame(conn, &reply); err != nil {
		complete(nil)
		return
	}
	complete(reply)
	s.writeResponse(conn, resp)
}
