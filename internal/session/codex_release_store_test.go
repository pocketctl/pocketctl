//go:build !windows

package session

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
)

func releaseFixture(t *testing.T) (string, string, *CodexRuntimeProvider, *atomic.Int32) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	state, _ := npmExecveFixture(t)
	native := codexNpmNativePath(state.Binary, state.Version)
	if err := os.WriteFile(native, []byte("#!/bin/sh\necho codex-cli "+state.Version+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(filepath.Dir(native)), "helper"), []byte("payload"), 0700); err != nil {
		t.Fatal(err)
	}
	count := &atomic.Int32{}
	return state.Binary, state.Version, &CodexRuntimeProvider{probe: func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		count.Add(1)
		return agentcontrol.CodexCapabilities{Version: state.Version, Core: true, TerminalRemote: true, SchemaHash: "v1"}, nil
	}}, count
}
func TestCodexReleaseDeduplicatesAcrossHomesAndProtectsReaders(t *testing.T) {
	bin, version, p, calls := releaseFixture(t)
	ctx := context.Background()
	type result struct {
		r    terminalRelease
		done func()
		err  error
	}
	results := make(chan result, 2)
	for i := 0; i < 2; i++ {
		go func() { r, d, e := p.prepareInstalled(ctx, bin, version); results <- result{r, d, e} }()
	}
	a, b := <-results, <-results
	if a.err != nil || b.err != nil || a.r.Digest != b.r.Digest || calls.Load() != 1 {
		t.Fatalf("preparation %v %v, probes %d", a.err, b.err, calls.Load())
	}
	for i, home := range []string{"h1", "h2"} {
		if err := p.releases.attach(home, uint64(i+1), a.r); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.releases.detach("h1", 1); err != nil {
		t.Fatal(err)
	}
	a.done()
	b.done()
	if _, err := os.Stat(a.r.binary()); err != nil {
		t.Fatal(err)
	}
	if err := p.releases.detach("h2", 2); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(a.r.binary()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unreferenced object retained: %v", err)
	}
}
func TestCodexReleaseRepairPreservesReferenceAndRejectsReplacedHelper(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	ctx := context.Background()
	r, done, err := p.prepareInstalled(ctx, bin, version)
	if err != nil {
		t.Fatal(err)
	}
	c := &codexCoordinator{codexHomeID: "primary", codexHome: t.TempDir()}
	snap := codexRuntimeSnapshot{Generation: 10, Version: version, SchemaHash: "v1", Binary: bin}
	c.runtime = &codexAppServerRuntime{}
	c.version = version
	c.schemaHash = snap.SchemaHash
	c.generation = snap.Generation
	if err := p.releases.attach(c.codexHomeID, snap.Generation, r); err != nil {
		t.Fatal(err)
	}
	done()
	// Source is still exact: the native npm wrapper retains updater ownership.
	path, err := p.repairGenerationClient(ctx, c, snap, false)
	if err != nil || path != bin {
		t.Fatalf("updater entry %q: %v", path, err)
	}
	source, _ := installedCodexRelease(bin, version)
	if err := os.WriteFile(filepath.Join(source, "helper"), []byte("replacement"), 0700); err != nil {
		t.Fatal(err)
	}
	r2, drop, err := p.prepareInstalled(ctx, bin, version)
	if err != nil {
		t.Fatal(err)
	}
	if r2.Digest == r.Digest {
		t.Fatal("same-version package replacement reused original identity")
	}
	defer drop()
	path, err = p.repairGenerationClient(ctx, c, snap, false)
	if err != nil || path != r.binary() {
		t.Fatalf("prior generation got %q %v", path, err)
	}
	if err := os.Remove(r.binary()); err != nil {
		t.Fatal(err)
	}
	if got := codexGenerationClientStatus(c.codexHomeID, c.codexHome, snap); got != "missing" {
		t.Fatal(got)
	}
	if _, err = p.repairGenerationClient(ctx, c, snap, false); err == nil {
		t.Fatal("accepted wrong content under original ref")
	}
	if err := os.WriteFile(filepath.Join(source, "helper"), []byte("payload"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err = p.repairGenerationClient(ctx, c, snap, false); err != nil {
		t.Fatal(err)
	}
	if got := codexGenerationClientStatus(c.codexHomeID, c.codexHome, snap); got != "cached" {
		t.Fatal(got)
	}
}
func TestCodexReleaseCopiesLegacyTreeAndRejectsSchemaMismatch(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	ctx := context.Background()
	source, _ := installedCodexRelease(bin, version)
	c := &codexCoordinator{codexHomeID: "home", codexHome: t.TempDir()}
	snap := codexRuntimeSnapshot{Generation: 1, Version: version, SchemaHash: "v1", Binary: filepath.Join(t.TempDir(), "absent")}
	c.runtime = &codexAppServerRuntime{}
	c.version = version
	c.schemaHash = snap.SchemaHash
	c.generation = snap.Generation
	dir := pinnedReleaseDir(c.codexHomeID, snap)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(dir, os.DirFS(source)); err != nil {
		t.Fatal(err)
	}
	candidate, err := p.repairGenerationClient(ctx, c, snap, false)
	if err != nil || !strings.HasPrefix(candidate, releaseStoreDir()) {
		t.Fatalf("legacy migration %q: %v", candidate, err)
	}
	snap.SchemaHash = "incompatible"
	if _, err = p.repairGenerationClient(ctx, c, snap, false); err == nil {
		t.Fatal("accepted release matching only the version")
	}
}
func npmReleaseArchive(t *testing.T, extra string) ([]byte, string, string, string) {
	t.Helper()
	platform, triple := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	pkg, version := "@openai/codex", "0.167.1-"+strings.TrimPrefix(platform, "codex-")
	meta, _ := json.Marshal(map[string]string{"name": pkg, "version": version})
	var out bytes.Buffer
	gz := gzip.NewWriter(&out)
	tw := tar.NewWriter(gz)
	files := map[string]string{"package/package.json": string(meta), "package/vendor/" + triple + "/bin/" + codexExecutableName(): "#!/bin/sh\necho codex-cli 0.167.1\n"}
	if extra != "" {
		files["package/vendor/"+triple+"/"+extra] = "bad"
	}
	for name, data := range files {
		err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0700, Size: int64(len(data)), Typeflag: tar.TypeReg})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = tw.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes(), pkg, version, triple
}
func TestCodexReleaseRegistryUsesExactVersionAndIntegrity(t *testing.T) {
	_, _, p, _ := releaseFixture(t)
	dir := t.TempDir()
	archive, _, version, _ := npmReleaseArchive(t, "")
	if err := os.WriteFile(filepath.Join(dir, "fixture.tgz"), archive, 0600); err != nil {
		t.Fatal(err)
	}
	h := sha512.Sum512(archive)
	t.Setenv("FIXTURE_INTEGRITY", base64.StdEncoding.EncodeToString(h[:]))
	t.Setenv("FIXTURE_NPM", dir)
	t.Setenv("ONLY_VERSION", "@openai/codex@"+version)
	script := "#!/bin/sh\n[ \"$2\" = \"$ONLY_VERSION\" ] || exit 2\ncase \"$1\" in\nview) echo '{\"integrity\":\"sha512-'\"$FIXTURE_INTEGRITY\"'\"}' ;;\npack) cp \"$FIXTURE_NPM/fixture.tgz\" . && echo '[{\"filename\":\"fixture.tgz\"}]' ;;\nesac\n"
	if err := os.WriteFile(filepath.Join(dir, "npm"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	r, done, err := p.fetchNpmRelease(context.Background(), "0.167.1", "v1", "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Version != "0.167.1" {
		t.Fatal(r.Version)
	}
	done()
	t.Setenv("FIXTURE_INTEGRITY", base64.StdEncoding.EncodeToString(make([]byte, 64)))
	if _, _, err := p.fetchNpmRelease(context.Background(), "0.167.1", "v1", ""); err == nil || !strings.Contains(err.Error(), "integrity") {
		t.Fatal(err)
	}
}
func TestCodexReleaseArchiveRejectsTraversal(t *testing.T) {
	archive, pkg, version, triple := npmReleaseArchive(t, "../other")
	dir := t.TempDir()
	file := filepath.Join(dir, "test.tgz")
	if err := os.WriteFile(file, archive, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	h := sha512.Sum512(archive)
	if _, err := extractVerifiedNpmRelease(context.Background(), f, h[:], dir, pkg, version, triple); err == nil {
		t.Fatal("accepted traversal")
	}
}

func TestCodexReleaseRejectsForeignPlatformAndInsufficientSpace(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	source, _ := installedCodexRelease(bin, version)
	manifest := filepath.Join(source, "codex-package.json")
	if err := os.WriteFile(manifest, []byte(`{"version":"0.167.1","target":"other","entrypoint":"bin/codex"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := p.prepareInstalled(context.Background(), bin, version); err == nil || !strings.Contains(err.Error(), "manifest") {
		t.Fatal(err)
	}
	if err := checkReleaseSpace(version, 20, 19); err == nil || !strings.Contains(err.Error(), "20 bytes needed, 19 bytes free") {
		t.Fatal(err)
	}
}

func TestCodexReleaseReconcilesInterruptedCandidateReference(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	r, release, err := p.prepareInstalled(context.Background(), bin, version)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	p.coordinator = &codexCoordinator{codexHomeID: "home", generation: 1}
	for _, g := range []uint64{1, 2} {
		if err := p.releases.attach("home", g, r); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.reconcileReleaseRefs("home", filepath.Join(t.TempDir(), "missing.state"), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := readReleaseRef(pinnedTerminalDir("home", 2)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphan still referenced: %v", err)
	}
	if id, err := readReleaseRef(pinnedTerminalDir("home", 1)); err != nil || id != r.Digest {
		t.Fatalf("live release reference changed: %s, %v", id, err)
	}
}

func TestCodexReleaseManifestExcludesUnrelatedSiblingsOnRollback(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	root, _ := installedCodexRelease(bin, version)
	_, target := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	meta, _ := json.Marshal(map[string]any{"layoutVersion": 1, "version": version, "target": target, "entrypoint": "bin/codex", "resourcesDir": "resources", "pathDir": "tools"})
	if err := os.WriteFile(filepath.Join(root, "codex-package.json"), meta, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "resources"), 0700); err != nil {
		t.Fatal(err)
	}
	helper := filepath.Join(root, "resources", "model.json")
	if err := os.WriteFile(helper, []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	a, done, err := p.prepareInstalled(context.Background(), bin, version)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	if err := os.WriteFile(filepath.Join(root, "unrelated.tgz"), []byte("extra"), 0600); err != nil {
		t.Fatal(err)
	}
	same, drop, err := p.prepareInstalled(context.Background(), bin, version)
	if err != nil {
		t.Fatal(err)
	}
	defer drop()
	if same.Digest != a.Digest {
		t.Fatal("unrelated sibling changed release identity")
	}
	if _, err := os.Stat(filepath.Join(releaseObjectDir(a.Digest), "files", "unrelated.tgz")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected sibling in object: %v", err)
	}
	if err := os.WriteFile(helper, []byte("b"), 0600); err != nil {
		t.Fatal(err)
	}
	b, drop, err := p.prepareInstalled(context.Background(), bin, version)
	if err != nil {
		t.Fatal(err)
	}
	defer drop()
	if b.Digest == a.Digest {
		t.Fatal("resource change failed to change release identity")
	}
}

func TestCodexReleaseRetainsServerImageAfterClientRefLoss(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	r, dispose, err := p.prepareInstalled(context.Background(), bin, version)
	if err != nil {
		t.Fatal(err)
	}
	path := daemon.CodexAppServerStatePath()
	if err := daemon.WriteCodexAppServerStateAt(path, &daemon.CodexAppServerState{Generation: 42, ProcessExecutable: r.binary()}); err != nil {
		t.Fatal(err)
	}
	dispose()
	if _, err := os.Stat(r.binary()); err != nil {
		t.Fatalf("lost durable server image: %v", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	p.releases.mu.Lock()
	p.releases.collectLocked(r.Digest)
	p.releases.mu.Unlock()
	if _, err := os.Stat(r.binary()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unreferenced server image retained: %v", err)
	}
}

func TestCodexReleaseRealNpmHonorsConfiguredRegistry(t *testing.T) {
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("npm not installed")
	}
	_, _, p, _ := releaseFixture(t)
	archive, pkg, version, _ := npmReleaseArchive(t, "")
	digest := sha512.Sum512(archive)
	var downloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/codex.tgz":
			downloads.Add(1)
			_, _ = w.Write(archive)
		case "/@openai/codex":
			dist := map[string]any{"tarball": "http://" + r.Host + "/codex.tgz", "integrity": "sha512-" + base64.StdEncoding.EncodeToString(digest[:]), "unpackedSize": 512}
			metadata := map[string]any{"name": pkg, "version": version, "dist": dist}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"name": pkg, "dist-tags": map[string]string{"latest": version}, "versions": map[string]any{version: metadata}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("npm_config_registry", server.URL)
	t.Setenv("npm_config_cache", t.TempDir())
	t.Setenv("npm_config_audit", "false")
	t.Setenv("npm_config_userconfig", filepath.Join(t.TempDir(), "npmrc"))
	r, done, err := p.fetchNpmRelease(context.Background(), "0.167.1", "v1", "")
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	if downloads.Load() == 0 || r.Version != "0.167.1" {
		t.Fatalf("downloaded %d, version %s", downloads.Load(), r.Version)
	}
}

func TestCodexReleaseColdStandaloneReconnectKeepsUpdaterLocation(t *testing.T) {
	bin, version, p, _ := releaseFixture(t)
	native, _ := installedCodexRelease(bin, version)
	c := &codexCoordinator{codexHomeID: "home", codexHome: t.TempDir(), version: version, generation: 1, schemaHash: "v1", runtime: &codexAppServerRuntime{}}
	root := localVersionRoots(c.codexHome, version)[0]
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(root, os.DirFS(native)); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(root, "bin", codexExecutableName())
	r, done, err := p.prepareInstalled(context.Background(), original, version)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.releases.attach("home", 1, r); err != nil {
		t.Fatal(err)
	}
	done()
	restarted := &CodexRuntimeProvider{probe: p.probe}
	path, err := restarted.repairGenerationClient(context.Background(), c, codexRuntimeSnapshot{Generation: 1, Binary: original, Version: version, SchemaHash: "v1"}, false)
	if err != nil || path != original {
		t.Fatalf("standalone updater entry: %q, %v", path, err)
	}
}
