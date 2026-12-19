package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/shirou/gopsutil/v3/disk"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
)

var errCodexReleaseChanged = errors.New("Codex installation changed during release preparation")

const codexReleaseProbeRevision = 1
const maxCodexReleaseBytes = 2 << 30
const maxCodexReleaseFiles = 4096

var exactCodexVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$`)
var codexReleaseDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type terminalRelease struct {
	Digest       string                         `json:"digest"`
	Version      string                         `json:"version"`
	Platform     string                         `json:"platform"`
	Revision     int                            `json:"probe_revision"`
	Capabilities agentcontrol.CodexCapabilities `json:"capabilities"`
}

type releaseFile struct {
	name string
	info os.FileInfo
}

type releaseMemo struct {
	source, object []releaseFile
	release        terminalRelease
}

// Only verified private objects are memoized. Pending stages and launchers hold
// a transient reference until a durable generation reference has been written.
type terminalReleaseStore struct {
	mu        sync.Mutex
	memo      map[string]releaseMemo
	preparing map[string]chan struct{}
	pins      map[string]int
	lastSweep time.Time
	registry  chan struct{}
}

type preparedReleaseKey struct{}

func releaseStoreDir() string {
	return filepath.Join(filepath.Dir(daemon.CodexAppServerStatePath()), "codex-terminal-releases", "objects")
}
func releaseObjectDir(digest string) string { return filepath.Join(releaseStoreDir(), digest) }
func codexExecutableName() string {
	if runtime.GOOS == "windows" {
		return "codex.exe"
	}
	return "codex"
}
func (r terminalRelease) binary() string {
	return filepath.Join(releaseObjectDir(r.Digest), "files", "bin", codexExecutableName())
}
func preparedTerminalRelease(ctx context.Context) (terminalRelease, bool) {
	r, ok := ctx.Value(preparedReleaseKey{}).(terminalRelease)
	return r, ok
}
func releaseProcessMatches(ctx context.Context, image string) bool {
	r, ok := preparedTerminalRelease(ctx)
	if !ok || !strings.HasPrefix(image, releaseStoreDir()+string(filepath.Separator)) {
		return true
	}
	return filepath.Clean(image) == r.binary()
}

func installedCodexRelease(binary, version string) (string, error) {
	if filepath.Base(binary) == "codex.js" {
		native := codexNpmNativePath(binary, version)
		if native == "" {
			return "", fmt.Errorf("cannot identify native npm distribution for Codex %s", version)
		}
		return filepath.Dir(filepath.Dir(native)), nil
	}
	// Standalone and native npm distributions include sibling helpers and
	// resources. An arbitrary custom launcher can depend on its own location.
	if filepath.Base(binary) != codexExecutableName() || filepath.Base(filepath.Dir(binary)) != "bin" {
		return "", nil
	}
	root := filepath.Dir(filepath.Dir(binary))
	if _, err := os.Stat(filepath.Join(root, "codex-package.json")); err == nil {
		return root, nil
	}
	_, triple := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	if filepath.Base(root) == version+"-"+triple && filepath.Base(filepath.Dir(root)) == "releases" || filepath.Base(root) == triple && filepath.Base(filepath.Dir(root)) == "vendor" {
		return root, nil
	}
	return "", nil
}

func releaseTree(root string) ([]releaseFile, error) {
	var allowed map[string]bool
	// A standalone archive can be unpacked alongside unrelated local files.
	// Its v1 manifest identifies the executable, resources and tools subtrees.
	if data, err := readSmallReleaseFile(filepath.Join(root, "codex-package.json"), 16<<10); err == nil {
		var manifest struct {
			LayoutVersion                     int
			Entrypoint, ResourcesDir, PathDir string
		}
		if err := json.Unmarshal(data, &manifest); err != nil {
			return nil, fmt.Errorf("invalid Codex release manifest: %w", err)
		}
		if manifest.LayoutVersion != 1 {
			return nil, fmt.Errorf("unsupported Codex release manifest layout %d", manifest.LayoutVersion)
		}
		allowed = map[string]bool{"codex-package.json": true, "bin": true}
		for _, d := range []string{manifest.ResourcesDir, manifest.PathDir} {
			if d != "" {
				if !filepath.IsLocal(d) || filepath.Base(d) != d {
					return nil, errors.New("invalid directory in Codex release manifest")
				}
				allowed[d] = true
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	var items []releaseFile
	var size int64
	err := filepath.WalkDir(root, func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if allowed != nil && filepath.Dir(path) == root && !allowed[e.Name()] {
			if e.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if path == root || e.IsDir() {
			return nil
		}
		info, err := e.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("unexpected Codex release file type at %s", path)
		}
		size += info.Size()
		if size > maxCodexReleaseBytes || len(items) >= maxCodexReleaseFiles {
			return errors.New("Codex release exceeds package limits")
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		items = append(items, releaseFile{filepath.ToSlash(name), info})
		return nil
	})
	if err == nil && len(items) == 0 {
		err = errors.New("empty Codex release")
	}
	return items, err
}
func sameReleaseTree(a, b []releaseFile) bool {
	if len(a) != len(b) {
		return false
	}
	for i, x := range a {
		y := b[i]
		if x.name != y.name || !os.SameFile(x.info, y.info) || x.info.Size() != y.info.Size() || !x.info.ModTime().Equal(y.info.ModTime()) || x.info.Mode() != y.info.Mode() {
			return false
		}
	}
	return true
}

type releaseReader struct {
	ctx context.Context
	io.Reader
}

func (r releaseReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(b)
}

func writeReleaseFile(ctx context.Context, digest hash.Hash, src, dst string, entry releaseFile) error {
	f, err := os.Open(filepath.Join(src, filepath.FromSlash(entry.name)))
	if err != nil {
		return err
	}
	defer f.Close()
	fileHash := sha256.New()
	var w io.Writer = fileHash
	var out *os.File
	if dst != "" {
		path := filepath.Join(dst, filepath.FromSlash(entry.name))
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		perm := os.FileMode(0400)
		if entry.info.Mode().Perm()&0111 != 0 {
			perm = 0500
		}
		out, err = os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
		if err != nil {
			return err
		}
		defer out.Close()
		w = io.MultiWriter(out, fileHash)
	}
	n, err := io.Copy(w, releaseReader{ctx, io.LimitReader(f, entry.info.Size()+1)})
	if err != nil {
		return err
	}
	if n != entry.info.Size() {
		return errCodexReleaseChanged
	}
	if out != nil {
		if err := out.Close(); err != nil {
			return err
		}
	}
	fmt.Fprintf(digest, "%s\x00%t\x00%d\x00%x\n", entry.name, entry.info.Mode().Perm()&0111 != 0, n, fileHash.Sum(nil))
	return nil
}
func releaseTreeDigest(ctx context.Context, src, dst string, files []releaseFile) (string, error) {
	h := sha256.New()
	for _, f := range files {
		if err := writeReleaseFile(ctx, h, src, dst, f); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func readReleaseMetadata(digest string) (terminalRelease, error) {
	var r terminalRelease
	if !codexReleaseDigest.MatchString(digest) {
		return r, errors.New("invalid Codex release digest")
	}
	data, err := readSmallReleaseFile(filepath.Join(releaseObjectDir(digest), "release.json"), 16<<10)
	if err != nil {
		return r, err
	}
	err = json.Unmarshal(data, &r)
	if err != nil || r.Digest != digest || r.Platform != runtime.GOOS+"/"+runtime.GOARCH || !exactCodexVersion.MatchString(r.Version) {
		return r, errors.New("invalid Codex release metadata")
	}
	return r, nil
}
func (s *terminalReleaseStore) useLocked(r terminalRelease) func() {
	if s.pins == nil {
		s.pins = map[string]int{}
	}
	s.pins[r.Digest]++
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.pins[r.Digest]--
		if s.pins[r.Digest] == 0 {
			delete(s.pins, r.Digest)
			s.collectLocked(r.Digest)
		}
	}
}

// Scanning only small references keeps retirement independent of package size.
// Any unreadable reference retains the object until the next sweep.
func (s *terminalReleaseStore) collectLocked(digest string) {
	if s.pins[digest] > 0 {
		return
	}
	root := filepath.Join(filepath.Dir(daemon.CodexAppServerStatePath()), "codex-terminal-clients")
	found := false
	err := filepath.WalkDir(root, func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			if path == root && errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if e.IsDir() {
			if path != root {
				rel, _ := filepath.Rel(root, path)
				if strings.Count(rel, string(filepath.Separator)) >= 2 {
					return fs.SkipDir
				}
			}
			return nil
		}
		if e.Name() != "release.ref" {
			return nil
		}
		v, err := readReleaseRef(filepath.Dir(path))
		if err != nil {
			return err
		}
		if v == digest {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	if !found && err == nil && !codexReleaseInHandoff(digest) {
		_ = os.RemoveAll(releaseObjectDir(digest))
	}
}

func readReleaseRef(dir string) (string, error) {
	b, err := readSmallReleaseFile(filepath.Join(dir, "release.ref"), 128)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(b))
	if !codexReleaseDigest.MatchString(id) {
		return "", errors.New("invalid Codex generation release reference")
	}
	return id, nil
}
func (s *terminalReleaseStore) attach(home string, g uint64, r terminalRelease) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := pinnedTerminalDir(home, g)
	old, err := readReleaseRef(dir)
	if err == nil {
		if old != r.Digest {
			return fmt.Errorf("generation %d already references another Codex release", g)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".ref-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(r.Digest + "\n")
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	return os.Rename(f.Name(), filepath.Join(dir, "release.ref"))
}

func (s *terminalReleaseStore) detach(home string, g uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := pinnedTerminalDir(home, g)
	id, err := readReleaseRef(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if id != "" {
		s.collectLocked(id)
	}
	return nil
}
func (p *CodexRuntimeProvider) checkRelease(ctx context.Context, binary, version, schema string) (agentcontrol.CodexCapabilities, error) {
	if _, err := agentcontrol.VerifyCodexRelease(ctx, binary, version); err != nil {
		return agentcontrol.CodexCapabilities{}, err
	}
	caps, err := p.probe(ctx, binary, version)
	if err == nil && (!caps.Managed() || caps.SchemaHash == "" || schema != "" && caps.SchemaHash != schema) {
		err = errors.New("Codex release lacks the running generation's managed schema")
	}
	return caps, err
}

// Stage under the target filesystem. A verified source stamp includes every
// helper; npm replacing any file invalidates the fast path.
func (p *CodexRuntimeProvider) prepareRelease(ctx context.Context, source, version, schema, expected string) (terminalRelease, func(), error) {
	var empty terminalRelease
	if !exactCodexVersion.MatchString(version) {
		return empty, nil, errors.New("invalid exact Codex release version")
	}
	key := source + "\x00" + version + "\x00" + schema + "\x00" + expected
	s := &p.releases
	for {
		s.mu.Lock()
		if wait := s.preparing[key]; wait != nil {
			s.mu.Unlock()
			select {
			case <-ctx.Done():
				return empty, nil, ctx.Err()
			case <-wait:
				continue
			}
		}
		if s.preparing == nil {
			s.preparing = map[string]chan struct{}{}
		}
		s.preparing[key] = make(chan struct{})
		memo := s.memo[key]
		s.mu.Unlock()
		defer func() { s.mu.Lock(); close(s.preparing[key]); delete(s.preparing, key); s.mu.Unlock() }()
		before, err := releaseTree(source)
		if err != nil {
			return empty, nil, err
		}
		if memo.release.Digest != "" && sameReleaseTree(before, memo.source) {
			s.mu.Lock()
			now, err := releaseTree(filepath.Dir(filepath.Dir(memo.release.binary())))
			if err == nil && sameReleaseTree(now, memo.object) {
				done := s.useLocked(memo.release)
				s.mu.Unlock()
				return memo.release, done, nil
			}
			s.mu.Unlock()
		}
		return p.stageRelease(ctx, key, source, version, schema, expected, before)
	}
}

func (p *CodexRuntimeProvider) stageRelease(ctx context.Context, key, source, version, schema, expected string, before []releaseFile) (terminalRelease, func(), error) {
	var empty terminalRelease
	store := releaseStoreDir()
	if err := os.MkdirAll(store, 0700); err != nil {
		return empty, nil, err
	}
	p.releases.sweep(store)
	// Reusing a published release must also work when free space is below
	// one more complete copy of this distribution.
	candidates, _ := os.ReadDir(store)
	for _, e := range candidates {
		known, err := readReleaseMetadata(e.Name())
		if err != nil || known.Version != version || schema != "" && known.Capabilities.SchemaHash != schema {
			continue
		}
		id, err := releaseTreeDigest(ctx, source, "", before)
		if err != nil {
			return empty, nil, err
		}
		if expected != "" && id != expected {
			return empty, nil, fmt.Errorf("Codex %s release differs from its original content", version)
		}
		m, e := readReleaseMetadata(id)
		if e == nil {
			if r, pin, e := p.verifiedReleaseObject(ctx, id, version, m.Capabilities.SchemaHash); e == nil && (schema == "" || r.Capabilities.SchemaHash == schema) {
				after, e := releaseTree(source)
				if e != nil || !sameReleaseTree(before, after) {
					pin()
					return empty, nil, errCodexReleaseChanged
				}
				p.releases.mu.Lock()
				obj := p.releases.memo[id].object
				p.releases.rememberLocked(key, releaseMemo{before, obj, r})
				p.releases.mu.Unlock()
				return r, pin, nil
			} else if pin != nil {
				pin()
			}
		}
		break
	}
	var needed int64
	for _, f := range before {
		needed += f.info.Size()
	}
	if space, err := disk.Usage(store); err == nil {
		if e := checkReleaseSpace(version, uint64(needed), space.Free); e != nil {
			return empty, nil, e
		}
	}
	stage, err := os.MkdirTemp(store, ".stage-")
	if err != nil {
		return empty, nil, err
	}
	defer os.RemoveAll(stage)
	files := filepath.Join(stage, "files")
	id, err := releaseTreeDigest(ctx, source, files, before)
	if err != nil {
		return empty, nil, fmt.Errorf("stage Codex %s: %w", version, err)
	}
	after, err := releaseTree(source)
	if err != nil || !sameReleaseTree(before, after) {
		return empty, nil, errCodexReleaseChanged
	}
	if expected != "" && expected != id {
		return empty, nil, fmt.Errorf("Codex %s release content differs from its saved identity", version)
	}
	// Check the existing object's content, including helpers, before trusting
	// its cached capability proof across a daemon restart.
	s := &p.releases
	r := terminalRelease{Digest: id, Version: version, Platform: runtime.GOOS + "/" + runtime.GOARCH, Revision: codexReleaseProbeRevision}
	obj := releaseObjectDir(id)
	s.mu.Lock()
	pin := s.useLocked(r)
	s.mu.Unlock()
	success := false
	defer func() {
		if !success {
			pin()
		}
	}()
	validExisting := false
	known, readErr := readReleaseMetadata(id)
	if readErr == nil && known.Version == version && known.Revision == codexReleaseProbeRevision && known.Capabilities.Managed() && (schema == "" || schema == known.Capabilities.SchemaHash) {
		storedFiles, statErr := releaseTree(filepath.Join(obj, "files"))
		if statErr == nil {
			got, hashErr := releaseTreeDigest(ctx, filepath.Join(obj, "files"), "", storedFiles)
			validExisting = hashErr == nil && got == id
		}
	}
	if validExisting {
		r = known
	} else {
		if err := verifyReleasePlatform(files, version); err != nil {
			return empty, nil, err
		}
		caps, err := p.checkRelease(ctx, filepath.Join(files, "bin", codexExecutableName()), version, schema)
		if err != nil {
			return empty, nil, fmt.Errorf("verify staged Codex release: %w", err)
		}
		r.Capabilities = caps
		data, err := json.Marshal(r)
		if err != nil {
			return empty, nil, err
		}
		if err := os.WriteFile(filepath.Join(stage, "release.json"), data, 0400); err != nil {
			return empty, nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !validExisting {
		// Another Home can publish identical content while this one probes.
		if _, err := os.Stat(obj); err == nil {
			// Only reuse the winner when the observed metadata still identifies
			// the same verified content. Keep existing live file paths stable.
			if existing, e := readReleaseMetadata(id); readErr != nil && e == nil && existing == r {
				validExisting = true
			} else {
				bad := stage + ".replaced"
				if err := os.Rename(obj, bad); err != nil {
					return empty, nil, err
				}
				if err := os.Rename(stage, obj); err != nil {
					_ = os.Rename(bad, obj)
					return empty, nil, err
				}
				defer os.RemoveAll(bad)
				validExisting = true
			}
		}
		if !validExisting {
			if err := os.Rename(stage, obj); err != nil {
				return empty, nil, err
			}
		}
	}
	items, err := releaseTree(filepath.Join(obj, "files"))
	if err != nil {
		return empty, nil, err
	}
	s.rememberLocked(key, releaseMemo{before, items, r})
	success = true
	return r, pin, nil
}

func (p *CodexRuntimeProvider) prepareInstalled(ctx context.Context, binary, version string) (terminalRelease, func(), error) {
	for attempt := 0; attempt < 2; attempt++ {
		source, err := installedCodexRelease(binary, version)
		if err != nil || source == "" {
			return terminalRelease{}, nil, err
		}
		r, done, err := p.prepareRelease(ctx, source, version, "", "")
		same, again := installedCodexRelease(binary, version)
		if err == nil && again == nil && same == source {
			return r, done, nil
		}
		if done != nil {
			done()
		}
		if err != nil && !errors.Is(err, errCodexReleaseChanged) && same == source && again == nil {
			return terminalRelease{}, nil, err
		}
		if attempt == 1 || ctx.Err() != nil {
			return terminalRelease{}, nil, errors.Join(err, again, errCodexReleaseChanged)
		}

	}
	panic("unreachable")
}

func (p *CodexRuntimeProvider) sameInstalledRelease(binary, version string, r terminalRelease) bool {
	dir, err := installedCodexRelease(binary, version)
	if err != nil || dir == "" {
		return false
	}
	items, err := releaseTree(dir)
	if err != nil {
		return false
	}
	p.releases.mu.Lock()
	defer p.releases.mu.Unlock()
	memo := p.releases.memo[dir+"\x00"+version+"\x00\x00"]
	return memo.release.Digest == r.Digest && sameReleaseTree(memo.source, items)
}
func (p *CodexRuntimeProvider) generationMatchesRelease(ctx context.Context, home string, g uint64) bool {
	r, ok := preparedTerminalRelease(ctx)
	if !ok {
		return true
	}
	id, err := readReleaseRef(pinnedTerminalDir(home, g))
	return errors.Is(err, os.ErrNotExist) || err == nil && id == r.Digest
}

func (s *terminalReleaseStore) rememberLocked(key string, m releaseMemo) {
	if s.memo == nil {
		s.memo = make(map[string]releaseMemo)
	}
	if len(s.memo) >= 64 {
		for k := range s.memo {
			delete(s.memo, k)
			break
		}
	}
	s.memo[key] = m
}
func (s *terminalReleaseStore) sweep(store string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Since(s.lastSweep) < time.Hour {
		return
	}
	s.lastSweep = time.Now()
	entries, _ := os.ReadDir(store)
	for _, e := range entries {
		info, err := e.Info()
		if err != nil || time.Since(info.ModTime()) < 24*time.Hour {
			continue
		}
		if codexReleaseDigest.MatchString(e.Name()) {
			s.collectLocked(e.Name())
		} else if strings.HasPrefix(e.Name(), ".stage-") {
			_ = os.RemoveAll(filepath.Join(store, e.Name()))
		}
	}
}

// Other package managers can install @openai/codex too. Retain their own
// launcher so its ownership detection and update command continue to apply.
func codexNPMUpdaterRoot(binary string) string {
	if filepath.Base(binary) != "codex.js" {
		return ""
	}
	root := filepath.Dir(filepath.Dir(binary))
	modules := filepath.Dir(filepath.Dir(root))
	if filepath.Base(modules) != "node_modules" || filepath.Base(filepath.Dir(root)) != "@openai" || filepath.Base(root) != "codex" {
		return ""
	}
	for dir := root; ; dir = filepath.Dir(dir) {
		switch filepath.Base(dir) {
		case ".pnpm", ".bun":
			return ""
		}
		if filepath.Base(dir) == "node_modules" {
			if _, e := os.Stat(filepath.Join(dir, ".modules.yaml")); e == nil {
				return ""
			}
		}
		if filepath.Base(dir) == "packages" {
			if _, e := os.Stat(filepath.Join(dir, "@openai", "codex.json")); e == nil {
				return ""
			}
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	return root
}

func checkReleaseSpace(version string, needed, free uint64) error {
	if needed > free {
		return fmt.Errorf("insufficient space for Codex %s: %d bytes needed, %d bytes free", version, needed, free)
	}
	return nil
}

func verifyReleasePlatform(root, version string) error {
	f, err := os.Open(filepath.Join(root, "codex-package.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	var manifest struct{ Version, Target, Entrypoint string }
	_, target := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	if err = json.NewDecoder(io.LimitReader(f, 16<<10)).Decode(&manifest); err != nil {
		return fmt.Errorf("invalid Codex release manifest: %w", err)
	}
	if manifest.Version != version || manifest.Target != target || filepath.ToSlash(manifest.Entrypoint) != "bin/"+codexExecutableName() {
		return fmt.Errorf("Codex release manifest declares %s %s %s, expected %s %s bin/%s", manifest.Version, manifest.Target, manifest.Entrypoint, version, target, codexExecutableName())
	}
	return nil
}

func readSmallReleaseFile(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err == nil && int64(len(b)) > limit {
		return nil, errors.New("Codex release metadata exceeds size limit")
	}
	return b, err
}

// Called only under the Home admission lock, after draining recovery. A
// malformed handoff or a competing daemon leaves every reference untouched.
func (p *CodexRuntimeProvider) reconcileReleaseRefs(home, current string, draining []string) error {
	root := filepath.Dir(pinnedTerminalDir(home, 0))
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	keep := make(map[uint64]bool)
	for _, c := range p.allCoordinators() {
		if c.codexHomeID == home {
			c.mu.Lock()
			keep[c.generation] = true
			c.mu.Unlock()
		}
	}
	// During startup terminal recovery runs before the project registry
	// is populated. Preserve project TUI release pins from the handoff too.
	projects, err := filepath.Glob(filepath.Join(projectStateDir(), "*.state"))
	if err != nil {
		return err
	}
	for _, path := range projects {
		state, err := daemon.ReadCodexAppServerStateAt(path)
		if err != nil {
			continue
		}
		if state.CodexHomeID == home && hasActiveCodexLease(state.Leases, state.Generation) {
			keep[state.Generation] = true
		}
	}
	for _, path := range append([]string{current}, draining...) {
		state, err := daemon.ReadCodexAppServerStateAt(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if state.CodexHomeID != "" && state.CodexHomeID != home || state.OwnerPID > 0 && state.OwnerPID != os.Getpid() && platform.NewProcessController().IsAlive(state.OwnerPID) {
			return nil
		}
		keep[state.Generation] = true
	}
	for _, e := range entries {
		g, err := strconv.ParseUint(e.Name(), 10, 64)
		if err != nil || !e.IsDir() || g == 0 || strconv.FormatUint(g, 10) != e.Name() || keep[g] {
			continue
		}
		if _, err := readReleaseRef(filepath.Join(root, e.Name())); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}
		if err := p.releases.detach(home, g); err != nil {
			return err
		}
	}
	return nil
}

// A durable server image is a reference too, including after accidental loss
// of its separate client ref. Incomplete handoffs retain the cached files.
func codexReleaseInHandoff(digest string) bool {
	current := daemon.CodexAppServerStatePath()
	bases := []string{current}
	entries, err := os.ReadDir(codexHomeRuntimeStateDir())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return true
	}
	for _, entry := range entries {
		if idx := strings.Index(entry.Name(), ".state"); idx > 0 {
			base := filepath.Join(codexHomeRuntimeStateDir(), entry.Name()[:idx]+".state")
			if !slices.Contains(bases, base) {
				bases = append(bases, base)
			}
		}
	}
	image := (terminalRelease{Digest: digest}).binary()
	for _, base := range bases {
		draining, err := agentcontrol.CodexDrainingHandoffs(base + ".draining")
		if err != nil {
			return true
		}
		for _, path := range append(draining, base) {
			state, err := daemon.ReadCodexAppServerStateAt(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || filepath.Clean(state.ProcessExecutable) == image {
				return true
			}
		}
	}
	return false
}

// A registry repair may fetch hundreds of MiB. Serialize explicit downloads
// across Homes, leaving local admission and remote input independent.
func (s *terminalReleaseStore) registrySlot(ctx context.Context) (func(), bool, error) {
	s.mu.Lock()
	if s.registry == nil {
		s.registry = make(chan struct{}, 1)
	}
	slot := s.registry
	s.mu.Unlock()
	waited := false
	select {
	case slot <- struct{}{}:
	default:
		waited = true
		select {
		case slot <- struct{}{}:
		case <-ctx.Done():
			return nil, true, ctx.Err()
		}
	}
	return func() { <-slot }, waited, nil
}
