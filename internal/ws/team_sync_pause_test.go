package ws

import (
	"context"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestTeamSyncPausePersistsAndIsReversible(t *testing.T) {
	dir := t.TempDir()
	connect := func() *Client {
		c := &Client{daemonID: "host"}
		if err := c.EnableSessionSync(dir, nil, nil); err != nil {
			t.Fatal(err)
		}
		c.syncGate.registered(protocol.RegisterAckMessage{Status: "ok", Capabilities: []string{sessionSyncCapability}})
		return c
	}
	c := connect()
	if ack, paused := c.PauseTeamSync(context.Background(), "team", func() bool { return false }); ack || paused {
		t.Fatal("an active session must decline the pause")
	}
	if ack, paused := c.PauseTeamSync(context.Background(), "team", func() bool { return true }); !ack || !paused {
		t.Fatal("idle session was not confirmed")
	}
	c = connect()
	c.syncGate.roots["child"] = "team"
	if !c.syncGate.excluded("child") || c.SessionFileAllowed("team", true) {
		t.Fatal("paused root leaked after restart")
	}
	if ack, _ := c.PauseTeamSync(context.Background(), "team", func() bool { return false }); !ack {
		t.Fatal("lost ACK retry was not idempotent")
	}
	if !c.ResumeTeamSync("team") || c.syncGate.excluded("child") || connect().syncGate.excluded("team") {
		t.Fatal("authorized continuation still excluded")
	}
	if !c.syncGate.exclude("personal") || c.ResumeTeamSync("personal") || !connect().syncGate.excluded("personal") {
		t.Fatal("a Team grant must not undo a permanent stop")
	}
}
