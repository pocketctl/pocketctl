package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
)

func localVersionRoots(home, version string) []string {
	_, triple := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	if triple == "" || !exactCodexVersion.MatchString(version) {
		return nil
	}
	var dirs []string
	for _, kind := range []string{"standalone", "app-server-daemon"} {
		dirs = append(dirs, filepath.Join(home, "packages", kind, "releases", version+"-"+triple))
	}
	return dirs
}
func codexGenerationClientStatus(homeID, home string, snap codexRuntimeSnapshot) string {
	if id, err := readReleaseRef(pinnedTerminalDir(homeID, snap.Generation)); err == nil {
		r, err := readReleaseMetadata(id)
		if err == nil && r.Version == snap.Version && r.Capabilities.SchemaHash == snap.SchemaHash {
			if st, err := os.Stat(r.binary()); err == nil && st.Mode().IsRegular() {
				return "cached"
			}
		}
		return "missing"
	}
	if s, err := os.Stat(filepath.Join(pinnedReleaseDir(homeID, snap), "bin", codexExecutableName())); err == nil && s.Mode().IsRegular() {
		return "legacy"
	}
	for _, dir := range localVersionRoots(home, snap.Version) {
		if s, err := os.Stat(filepath.Join(dir, "bin", codexExecutableName())); err == nil && s.Mode().IsRegular() {
			return "installed"
		}
	}
	if filepath.Base(snap.Binary) == "codex.js" && codexNpmNativePath(snap.Binary, snap.Version) == "" {
		return "missing"
	}
	if s, err := os.Stat(snap.Binary); err == nil && s.Mode().IsRegular() {
		return "installation-unverified"
	}
	return "missing"
}

// Verify immutable bytes on the first read by this daemon. An unchanged
// inventory thereafter reuses the version/schema proof of this probe revision.
func (p *CodexRuntimeProvider) verifiedReleaseObject(ctx context.Context, id, version, schema string) (terminalRelease, func(), error) {
	s := &p.releases
	var empty terminalRelease
	r, err := readReleaseMetadata(id)
	if err != nil {
		return empty, nil, err
	}
	if r.Version != version || r.Capabilities.SchemaHash != schema || !r.Capabilities.Managed() {
		return empty, nil, errors.New("saved Codex release schema or version differs")
	}
	s.mu.Lock()
	done := s.useLocked(r)
	memo := s.memo[id]
	s.mu.Unlock()
	ok := false
	defer func() {
		if !ok {
			done()
		}
	}()
	root := filepath.Dir(filepath.Dir(r.binary()))
	files, err := releaseTree(root)
	if err != nil {
		return empty, nil, err
	}
	if !sameReleaseTree(memo.object, files) || memo.release != r {
		digest, err := releaseTreeDigest(ctx, root, "", files)
		if err != nil {
			return empty, nil, err
		}
		if digest != id {
			return empty, nil, errors.New("cached Codex release content check failed")
		}
		if _, err := p.checkRelease(ctx, r.binary(), version, schema); err != nil {
			return empty, nil, err
		}
		s.mu.Lock()
		s.rememberLocked(id, releaseMemo{release: r, object: files})
		s.mu.Unlock()
	}
	ok = true
	return r, done, nil
}

func (p *CodexRuntimeProvider) repairGenerationClient(ctx context.Context, c *codexCoordinator, snap codexRuntimeSnapshot, network bool) (string, error) {
	expect, err := readReleaseRef(pinnedTerminalDir(c.codexHomeID, snap.Generation))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if expect == "" {
		c.mu.Lock()
		if c.runtime != nil {
			image := c.runtime.ProcessExecutable
			if rel, e := filepath.Rel(releaseStoreDir(), image); e == nil {
				id := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(image))))
				if codexReleaseDigest.MatchString(id) && rel == filepath.Join(id, "files", "bin", codexExecutableName()) {
					expect = id
				}
			}
		}
		c.mu.Unlock()
	}
	attach := func(r terminalRelease, done func()) (string, error) {
		defer done()
		selected := r.binary()
		if p.originalReleaseMatches(ctx, snap.Binary, r) {
			selected = snap.Binary
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.runtime == nil || c.shuttingDown || c.generation != snap.Generation || c.version != snap.Version || c.schemaHash != snap.SchemaHash {
			return "", errors.New("Codex generation retired or changed during client repair")
		}
		if err := p.releases.attach(c.codexHomeID, snap.Generation, r); err != nil {
			return "", err
		}
		return selected, nil
	}
	var failures []error
	if expect != "" {
		if r, done, e := p.verifiedReleaseObject(ctx, expect, snap.Version, snap.SchemaHash); e == nil {
			return attach(r, done)
		} else {
			failures = append(failures, e)
		}
	}
	source, e := installedCodexRelease(snap.Binary, snap.Version)
	if source != "" && e == nil {
		if r, done, e := p.prepareRelease(ctx, source, snap.Version, snap.SchemaHash, expect); e == nil {
			return attach(r, done)
		} else {
			failures = append(failures, e)
		}
	}
	if source == "" && e == nil && expect == "" {
		if _, e := p.checkRelease(ctx, snap.Binary, snap.Version, snap.SchemaHash); e == nil {
			return snap.Binary, nil
		} else {
			failures = append(failures, e)
		}
	}
	for _, dir := range append([]string{pinnedReleaseDir(c.codexHomeID, snap)}, localVersionRoots(c.codexHome, snap.Version)...) {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if _, e := os.Stat(dir); e != nil {
			continue
		}
		if r, done, e := p.prepareRelease(ctx, dir, snap.Version, snap.SchemaHash, expect); e == nil {
			return attach(r, done)
		} else {
			failures = append(failures, e)
		}
	}
	if expect == "" {
		entries, e := os.ReadDir(releaseStoreDir())
		if e != nil && !errors.Is(e, os.ErrNotExist) {
			return "", e
		}
		var candidates []string
		for _, entry := range entries {
			if r, e := readReleaseMetadata(entry.Name()); e == nil && r.Version == snap.Version && r.Capabilities.SchemaHash == snap.SchemaHash {
				candidates = append(candidates, r.Digest)
			}
		}
		if len(candidates) > 1 {
			return "", fmt.Errorf("multiple Codex %s releases match this legacy generation without a saved content identity", snap.Version)
		}
		if len(candidates) == 1 {
			if r, done, e := p.verifiedReleaseObject(ctx, candidates[0], snap.Version, snap.SchemaHash); e == nil {
				return attach(r, done)
			} else {
				failures = append(failures, e)
			}
		}
	}
	if network {
		if filepath.Base(snap.Binary) != "codex.js" {
			return "", errors.New("registry repair requires an npm-managed Codex installation")
		}
		unlock, waited, e := p.releases.registrySlot(ctx)
		if e != nil {
			return "", e
		}
		defer unlock()
		if waited {
			if path, e := p.repairGenerationClient(ctx, c, snap, false); e == nil {
				return path, nil
			}
		}
		r, done, e := p.fetchNpmRelease(ctx, snap.Version, snap.SchemaHash, expect)
		if e == nil {
			return attach(r, done)
		}
		failures = append(failures, e)
	}
	failures = append(failures, fmt.Errorf("run pocketctl agent codex repair %s with the original CODEX_HOME", snap.Version))
	return "", &codexClientUnavailableError{version: snap.Version, err: fmt.Errorf("Codex %s terminal executable unavailable for generation %d: %w", snap.Version, snap.Generation, errors.Join(failures...))}
}

func (p *CodexRuntimeProvider) RepairCodexRelease(ctx context.Context, req agentcontrol.CodexRepairPayload) (agentcontrol.CodexRepairResult, error) {
	var result agentcontrol.CodexRepairResult
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	releaseUpdate, lockErr := daemon.LockCodexTerminalUpdate(filepath.Dir(daemon.CodexAppServerStatePath()), false)
	if lockErr != nil {
		return result, lockErr
	}
	defer releaseUpdate()
	if !exactCodexVersion.MatchString(req.Version) {
		return result, errors.New("repair requires one exact Codex version")
	}
	p.lifecycleMu.RLock()
	defer p.lifecycleMu.RUnlock()
	if p.stopped {
		return result, errors.New("Codex runtime provider has stopped")
	}
	profile, err := p.profileForHomeID(req.HomeID)
	if err != nil {
		return result, err
	}
	// Downloads and cold checks can run while this Home admits another
	// version. Publication rechecks the target generation under its own lock.
	for _, c := range p.terminalCoordinators() {
		if c.codexHomeID != profile.ID {
			continue
		}
		snap, ok := c.status()
		if !ok || snap.Version != req.Version {
			continue
		}
		if _, e := p.repairGenerationClient(ctx, c, snap, req.Registry); e != nil {
			return result, e
		}
		result.Generations = append(result.Generations, snap.Generation)
	}
	if len(result.Generations) == 0 {
		return result, fmt.Errorf("no live Codex generation for %s in Home %s", req.Version, profile.ID)
	}
	slices.Sort(result.Generations)
	return result, nil
}

// Standalone Codex determines its updater from the real version directory.
// Re-establish the source content proof after daemon restart before returning
// that path, even if only an older generation still uses the installation.
func (p *CodexRuntimeProvider) originalReleaseMatches(ctx context.Context, binary string, r terminalRelease) bool {
	if p.sameInstalledRelease(binary, r.Version, r) {
		return true
	}
	root, err := installedCodexRelease(binary, r.Version)
	if err != nil || root == "" {
		return false
	}
	before, err := releaseTree(root)
	if err != nil {
		return false
	}
	id, err := releaseTreeDigest(ctx, root, "", before)
	if err != nil || id != r.Digest {
		return false
	}
	after, err := releaseTree(root)
	if err != nil || !sameReleaseTree(before, after) {
		return false
	}
	items, err := releaseTree(filepath.Dir(filepath.Dir(r.binary())))
	if err != nil {
		return false
	}
	p.releases.mu.Lock()
	p.releases.rememberLocked(root+"\x00"+r.Version+"\x00\x00", releaseMemo{before, items, r})
	p.releases.mu.Unlock()
	return true
}
