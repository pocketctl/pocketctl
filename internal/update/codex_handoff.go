package update

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"strings"

	"github.com/pocketctl/pocketctl/internal/daemon"
)

var ErrCodexHandoffIncompatible = errors.New("the candidate cannot recover this user's multi-generation Codex terminal handoffs; keep the current daemon until the affected generations retire")

// GuardCodexUpdate holds incompatible candidates outside the active handoff
// registry through swap and restart. The remote journal pins the original home.
func GuardCodexUpdate(home, candidate, sha string) (func(), error) {
	return guardCodexUpdateHomes([]string{home}, candidate, sha)
}

// The interactive updater can have an explicit HOME while replacing the
// executable used by this account's supervised daemon under its normal home.
func GuardLocalCodexUpdate(home, candidate, sha string) (func(), error) {
	homes := []string{home}
	if account, err := user.Current(); err == nil && filepath.IsAbs(account.HomeDir) {
		homes = append(homes, account.HomeDir)
	}
	return guardCodexUpdateHomes(homes, candidate, sha)
}

func guardCodexUpdateHomes(homes []string, candidate, sha string) (func(), error) {
	reader, err := verifiedCodexHandoffReader(candidate, sha)
	if err != nil {
		return nil, err
	}
	if reader {
		return func() {}, nil
	}
	var releases []func()
	release := func() {
		for _, done := range releases {
			done()
		}
	}
	seen := map[string]bool{}
	for _, home := range homes {
		if !filepath.IsAbs(home) {
			release()
			return nil, errors.New("cannot verify Codex handoffs without the daemon user's home")
		}
		dir := filepath.Join(home, ".pocketctl")
		if resolved, err := filepath.EvalSymlinks(dir); err == nil {
			dir = resolved
		}
		if seen[dir] {
			continue
		}
		seen[dir] = true
		done, err := daemon.LockCodexTerminalUpdate(dir, true)
		if err != nil {
			release()
			return nil, err
		}
		releases = append(releases, done)
		required, err := daemon.NeedsCodexTerminalReader(dir)
		if err != nil {
			release()
			return nil, fmt.Errorf("cannot verify Codex handoff compatibility: %w", err)
		}
		if required {
			release()
			return nil, ErrCodexHandoffIncompatible
		}
	}
	return release, nil
}

// Read the declaration from the exact bytes matching the official digest.
// The installation path independently verifies the SHA at swap.
func verifiedCodexHandoffReader(path, wantSHA string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("invalid daemon update image")
	}
	// Construct delimiters separately from the actual reader declaration.
	marker := append([]byte{0}, "PocketCtl reader: "...)
	marker = append(marker, "codex-terminal-handoff-v2"...)
	marker = append(marker, 0)
	h := sha256.New()
	buf := make([]byte, 64<<10)
	carry := 0
	found := false
	for {
		n, err := f.Read(buf[carry:])
		h.Write(buf[carry : carry+n])
		if !found {
			found = bytes.Contains(buf[:carry+n], marker)
		}
		next := min(len(marker)-1, carry+n)
		copy(buf[:next], buf[carry+n-next:carry+n])
		carry = next
		if err == io.EOF {
			break
		}
		if err != nil {
			return false, err
		}
	}
	if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), wantSHA) {
		return false, errors.New("Codex compatibility probe: candidate digest changed")
	}
	return found, nil
}
