//go:build darwin || linux

package workspacelite

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Test-only pipe, not a transport. The target receives a public key and
// material, never a source path, attachment, private key or command.
type reviewFixture struct {
	State    ReviewState
	Permit   ReviewPermit
	Journal  string
	Public   ed25519.PublicKey
	Delivery []byte
}

func reviewChallenge(nonce string, p ReviewPermit) []byte {
	return []byte("r52-c-test/" + nonce + "/" + digest(p))
}

func runReviewTarget(t *testing.T) {
	var f reviewFixture
	input := json.NewDecoder(os.Stdin)
	if input.Decode(&f) != nil || len(f.Public) != ed25519.PublicKeySize {
		t.Fatal("fixture")
	}
	g := ReviewGate{Journal: f.Journal, Live: func() (ReviewState, bool) { return f.State, true }}
	g.Disconnect = make(chan struct{})
	g.Authorize = func(ctx context.Context, p ReviewPermit, nonce string) bool {
		fmt.Println(nonce)
		var response []byte
		return input.Decode(&response) == nil && ctx.Err() == nil && ed25519.Verify(f.Public, reviewChallenge(nonce, p), response)
	}
	err := g.ConsumeRemote(t.Context(), f.Permit, material, func() bool {
		return ed25519.Verify(f.Public, reviewChallenge("delivery", f.Permit), f.Delivery)
	})
	switch err {
	case ErrReviewUsed:
		os.Exit(21)
	case ErrDenied:
		os.Exit(22)
	case nil:
		// Terminate immediately after admission; there is no caller acknowledgement.
		os.Exit(23)
	default:
		t.Fatal(err)
	}
}

func TestReviewSignedProcess(t *testing.T) {
	if os.Getenv("PCTL_R51_TARGET") == "child" {
		runReviewTarget(t)
		return
	}
	_, _, sourceState := reviewTestGate(t, true)
	root := os.Getenv("PCTL_R51_SOURCE")
	var scope FileScope
	if root == "" {
		grant, _ := fixture(t)
		root = grant.Repos[0].Path
		sampleWrite(t, root+"/item", "review fixture")
		scope = localScope(t, root, map[string]string{"item": ""})
	} else {
		if filepath.Dir(root) != os.Getenv("TMPDIR") || !canonical(root) || !fullSHA.MatchString(os.Getenv("PCTL_R51_HEAD")) {
			t.Fatal("expected an isolated copy")
		}
		scope = localScope(t, root, map[string]string{"internal/workspacelite/review_gate_unix.go": "", "internal/workspacelite/review_gate_unix_test.go": ""})
	}
	scope.Host = sourceState.Source.DaemonID
	scope.Workspace = strings.Replace(scope.Workspace, "r5-c:", scope.Host+":", 1)
	source := func() FilePacket {
		packet, e := SampleFiles(t.Context(), scope, func() bool { return sourceState.Dispatch })
		if e != nil || packet.Text != nil {
			t.Fatal("source sampling", e)
		}
		return packet
	}
	orig := source()
	if head := os.Getenv("PCTL_R51_HEAD"); head != "" && head != orig.Manifest.Head {
		t.Fatal("wrong commit")
	}
	var s *ReviewState
	var g ReviewGate
	var p ReviewPermit
	pub, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	defer clear(key)
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	var lastNonce string
	attempt := func(want int, scenario string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestReviewSignedProcess$")
		defer func() {
			if cmd.Process != nil && cmd.ProcessState == nil {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}
		}()
		cmd.Dir = s.TargetRoot
		cmd.Env = []string{"PCTL_R51_TARGET=child", "TMPDIR=" + os.TempDir()}
		in, e := cmd.StdinPipe()
		if e != nil {
			t.Fatal(e)
		}
		out, e := cmd.StdoutPipe()
		if e != nil {
			t.Fatal(e)
		}
		if e = cmd.Start(); e != nil {
			t.Fatal(e)
		}
		enc := json.NewEncoder(in)
		if e = enc.Encode(reviewFixture{*s, p, g.Journal, pub, ed25519.Sign(key, reviewChallenge("delivery", p))}); e != nil {
			t.Fatal(e)
		}
		nonce, readErr := bufio.NewReader(out).ReadString('\n')
		if readErr == nil {
			if want == 21 || len(nonce) != 65 {
				t.Fatal("unexpected challenge")
			}
			proof := p
			proof.Version = source().Version
			switch scenario {
			case "version":
				proof.Version = sampleSum([]byte("different version"))
			case "replacement":
				proof.Source.Connection = "replacement"
			}
			reply := ed25519.Sign(key, reviewChallenge(strings.TrimSpace(nonce), proof))
			switch scenario {
			case "lost":
				// Close the pipe after the durable reservation without replying.
			case "revoked":
				// A valid delivery plus a signed denial is not a positive approval.
				denial := ed25519.Sign(key, reviewChallenge("deny/"+strings.TrimSpace(nonce), proof))
				if e = enc.Encode(denial); e != nil {
					t.Fatal(e)
				}
			case "stale":
				if lastNonce == "" || lastNonce == strings.TrimSpace(nonce) {
					t.Fatal("missing or reused nonce")
				}
				if e = enc.Encode(ed25519.Sign(key, reviewChallenge(lastNonce, proof))); e != nil {
					t.Fatal(e)
				}
			default:
				if e = enc.Encode(reply); e != nil {
					t.Fatal(e)
				}
				lastNonce = strings.TrimSpace(nonce)
			}
		} else if want != 21 {
			t.Fatal("missing challenge")
		}
		in.Close()
		var exit *exec.ExitError
		if e = cmd.Wait(); !errors.As(e, &exit) || exit.ExitCode() != want {
			t.Fatal("child outcome", e)
		}
	}
	// Every case uses a newly provisioned target and request. Replaying the
	// same envelope after target exit must not elicit another nonce.
	for _, scenario := range []string{"normal", "stale", "revoked", "lost", "version", "replacement"} {
		g, p, s = reviewTestGate(t, true)
		p.RequestID = "r52-" + scenario
		s.Target.SessionID = "target-" + scenario
		p.Target = s.Target
		p.Version = orig.Version
		want := 22
		if scenario == "normal" {
			want = 23
		}
		attempt(want, scenario)
		attempt(21, scenario)
		t.Logf("case=%s admitted=%t restart=used", scenario, want == 23)
	}
	t.Logf("head=%s version=%s files=%d admissions=1", orig.Manifest.Head, orig.Version, len(orig.Manifest.Files))
}
