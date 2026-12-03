//go:build linux || darwin

package agentcontrol

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/platform"
)

type testTUIObserver struct {
	fakeRuntimeProvider
	reply chan string
}

func (p *testTUIObserver) BeginTUIObservation(pid int, request TUIObservation) (func(json.RawMessage), error) {
	return func(reply json.RawMessage) { p.reply <- string(reply) }, nil
}
func TestTUICredentialCheckedControlCompletesBeforeReturning(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "tui-ctrl-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "agent.sock")
	provider := &testTUIObserver{reply: make(chan string, 1)}
	server := NewServer(socket, map[string]RuntimeProvider{AgentCodex: provider})
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := NewAgentClient(socket, AgentCodex)
	req := TUIObservation{Method: "turn/start", Params: json.RawMessage(`{"threadId":"one"}`)}
	done := client.beginTUIObservation(req)
	if done == nil {
		t.Fatal("no observer")
	}
	const ack = `{"turn":{"id":"reply-one"}}`
	done(json.RawMessage(ack))
	select {
	case got := <-provider.reply:
		if got != ack {
			t.Fatalf("ack=%q", got)
		}
	default:
		t.Fatal("reply not recorded")
	}
	body, _ := json.Marshal(req)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	err = client.call(ctx, Request{ID: "forged", Version: ProtocolVersion, Method: MethodTUIRequest, Agent: AgentCodex, ClientPID: os.Getpid() + 1, Payload: body}, nil)
	if err == nil {
		t.Fatal("claim for different kernel PID accepted")
	}
}

func TestTUISenderRequiresExactNativePeerBirthAndRemote(t *testing.T) {
	const uri = "unix:///tmp/test-tui.sock"
	cmd := exec.Command("/bin/sh", "-c", "read value", "sh", "--remote", uri)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); cmd.Wait() }()
	birth, err := platform.ProcessStartIdentity(cmd.Process.Pid)
	if err != nil {
		t.Fatal(err)
	}
	req := TUIObservation{PeerPID: cmd.Process.Pid, PeerBirth: birth, URI: uri}
	if err = ValidateTUISender(os.Getpid(), req, "/bin/sh"); err != nil {
		t.Fatal(err)
	}
	bad := req
	bad.PeerBirth += "invalid"
	if ValidateTUISender(os.Getpid(), bad, "/bin/sh") == nil {
		t.Fatal("stale native PID accepted")
	}
	bad = req
	bad.URI = uri + "other"
	if ValidateTUISender(os.Getpid(), bad, "/bin/sh") == nil {
		t.Fatal("different remote accepted")
	}
	if ValidateTUISender(os.Getpid(), req, "/bin/ls") == nil {
		t.Fatal("different executable accepted")
	}
}
