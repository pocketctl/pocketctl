package session

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/sessionfile"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

// LinkedCodexTurn is a convenience for the local CLI. It finds only the
// producer of an exact link. It never opens the destination or grants a read.
// An explicit turn can still be supplied when native history is unavailable.
func LinkedCodexTurn(id, target string) (string, error) {
	missing := errors.New("no matching final reply in local Codex history; specify --turn")
	if uid, err := uuid.Parse(id); err != nil || uid.String() != id || !filepath.IsAbs(target) {
		return "", missing
	}
	for _, profile := range adapter.CodexHomeProfiles() {
		path := findCodexUsageRollout(profile.Home, id)
		if !strings.HasPrefix(path, "sessions/") || !strings.HasSuffix(path, ".jsonl") {
			continue
		}
		f := openCodexUsageFile(profile.Home, path)
		if f == nil {
			continue
		}
		turn := linkedTurn(f, id, target)
		f.Close()
		if turn != "" {
			return turn, nil
		}
	}
	return "", missing
}

func linkedTurn(input io.Reader, id, target string) string {
	r := bufio.NewReaderSize(io.LimitReader(input, 128<<20), 256<<10)
	var cwd, latest string
	for first := true; ; first = false {
		line, err := r.ReadSlice('\n')
		if err == bufio.ErrBufferFull && !first {
			// Skip huge tool outputs and images without retaining their bodies.
			for err == bufio.ErrBufferFull {
				_, err = r.ReadSlice('\n')
			}
			if err == nil {
				continue
			}
		}
		if err != nil {
			break
		}
		if !first && !bytes.Contains(line, []byte("task_complete")) {
			continue
		}
		var event struct {
			Type    string `json:"type"`
			Payload struct {
				ID      string `json:"id"`
				Cwd     string `json:"cwd"`
				Type    string `json:"type"`
				Thread  string `json:"thread_id"`
				Turn    string `json:"turn_id"`
				Message string `json:"last_agent_message"`
			} `json:"payload"`
		}
		if json.Unmarshal(line, &event) != nil {
			return ""
		}
		p := event.Payload
		if first {
			if event.Type != "session_meta" || p.ID != id {
				return ""
			}
			cwd = p.Cwd
			continue
		}
		if event.Type != "event_msg" || p.Type != "task_complete" || p.Turn == "" || p.Thread != "" && p.Thread != id || p.Message == "" || sessionfile.Risky(p.Message) {
			continue
		}
		tree := goldmark.New().Parser().Parse(text.NewReader([]byte(p.Message)))
		_ = ast.Walk(tree, func(n ast.Node, enter bool) (ast.WalkStatus, error) {
			if !enter {
				return ast.WalkContinue, nil
			}
			var dest []byte
			switch link := n.(type) {
			case *ast.Link:
				dest = link.Destination
			case *ast.Image:
				dest = link.Destination
			default:
				return ast.WalkContinue, nil
			}
			u, err := url.Parse(string(dest))
			if err != nil || u.User != nil || u.Host != "" || u.Scheme != "" && u.Scheme != "file" || u.Opaque != "" || u.Path == "" || strings.HasPrefix(u.Path, "//") {
				return ast.WalkContinue, nil
			}
			path := u.Path
			if !filepath.IsAbs(path) && filepath.IsLocal(path) && filepath.IsAbs(cwd) {
				path = filepath.Join(cwd, path)
			}
			if path == target {
				latest = p.Turn
				return ast.WalkStop, nil
			}
			return ast.WalkContinue, nil
		})
	}
	return latest
}
