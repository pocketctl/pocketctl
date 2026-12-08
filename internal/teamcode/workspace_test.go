package teamcode

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/sessiondocument"
)

func TestThreeWorkspacesMergeFrozenInputs(t *testing.T) {
	ctx := context.Background()
	run := func(dir string, args ...string) string {
		t.Helper()
		out, e := git(ctx, dir, args...)
		if e != nil {
			t.Fatal(e)
		}
		return strings.TrimSpace(string(out))
	}
	put := func(file string, b []byte) {
		t.Helper()
		if e := os.MkdirAll(filepath.Dir(file), 0700); e != nil {
			t.Fatal(e)
		}
		if e := os.WriteFile(file, b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	repo := t.TempDir()
	run(repo, "init", "--quiet", "--template=")
	put(filepath.Join(repo, "README"), []byte("base"))
	run(repo, "add", "README")
	run(repo, "commit", "-qm", "baseline")
	base := run(repo, "rev-parse", "HEAD")
	all := []string{"relay", "web", "ios"}
	auth := func(id, kind string, paths []string) *protocol.CollaborationAuthorization {
		return &protocol.CollaborationAuthorization{CallID: "call-" + id, BindingID: "binding", OfferID: "offer", Delivery: &protocol.TeamDeliveryBinding{AttemptID: id, Code: &protocol.TeamCodeStep{TeamCodeScope: protocol.TeamCodeScope{Repository: "team/project", BaseSHA: base, Paths: paths}, Kind: kind}}}
	}
	type output struct {
		s     source
		files map[string][]byte
	}
	prepare := func(dir string, a *protocol.CollaborationAuthorization, inputs []output) error {
		sources := []source{}
		prefix := filepath.Join(dir, ".pocketctl-inputs", digest([]byte(a.CallID)))
		for _, out := range inputs {
			sources = append(sources, out.s)
			for id, b := range out.files {
				put(filepath.Join(prefix, "files", digest([]byte(out.s.Attempt+"/"+out.s.Submission+"/"+id))), b)
			}
		}
		encoded, _ := json.Marshal(sources)
		a.Delivery.Code.InputHash = digest(encoded)
		a.Delivery.Code.LeaseGeneration = 1
		a.Delivery.Code.Upstream = nil
		for _, s := range sources {
			a.Delivery.Code.Upstream = append(a.Delivery.Code.Upstream, protocol.TeamCodeDependency{StepID: s.Step, AttemptID: s.Attempt, SubmissionID: s.Submission})
		}
		data, _ := json.Marshal(map[string]any{"input_hash": a.Delivery.Code.InputHash, "call_id": a.CallID, "attempt_id": a.Delivery.AttemptID, "inputs": sources})
		put(filepath.Join(prefix, "inputs.json"), data)
		return Prepare(ctx, dir, repo, a)
	}
	export := func(dir string, a *protocol.CollaborationAuthorization) output {
		t.Helper()
		m, b, e := Export(ctx, dir, a)
		if e != nil {
			t.Fatal(e)
		}
		data, _ := json.Marshal(m)
		files := map[string][]byte{ManifestID: data, BundleID: b}
		s := source{Step: a.CallID, Call: a.CallID, Attempt: a.Delivery.AttemptID, Submission: "submission-" + a.CallID, Head: m.Head, Code: a.Delivery.Code}
		if m.Prepared != "" {
			inputs, err := frozenSources(dir, ".pocketctl-inputs/"+digest([]byte(a.CallID))+"/", a)
			if err != nil {
				t.Fatal(err)
			}
			for _, input := range inputs {
				if input.Code != nil {
					s.InputHeads = append(s.InputHeads, input.Head)
				}
			}
		}
		for id, b := range files {
			s.Artifacts = append(s.Artifacts, protocol.TeamDeliveryArtifact{ID: id, ByteSize: len(b), SHA256: digest(b)})
		}
		return output{s, files}
	}
	var branches []output
	for _, scope := range all {
		dir := t.TempDir()
		a := auth(scope, "develop", []string{scope})
		if e := prepare(dir, a, nil); e != nil {
			t.Fatal(e)
		}
		path := scope + "/feature"
		put(filepath.Join(dir, path), []byte(scope))
		run(dir, "add", path)
		run(dir, "commit", "-qm", "change "+scope)
		branches = append(branches, export(dir, a))
		put(filepath.Join(dir, "private"), []byte("private"))
		run(dir, "add", "private")
		run(dir, "commit", "-qm", "out of scope")
		run(dir, "rm", "private")
		run(dir, "commit", "-qm", "revert")
		if _, _, e := Export(ctx, dir, a); e == nil {
			t.Fatal("export accepted out-of-scope intermediate commit")
		}
	}
	t.Run("test and release the accepted commit in separate workspaces", func(t *testing.T) {
		upstream := branches[0]
		developed := upstream.s.Head
		for _, stage := range []string{"staging", "production"} {
			dir := t.TempDir()
			job := auth(stage, stage, all)
			if err := prepare(dir, job, []output{upstream}); err != nil {
				t.Fatal(err)
			}
			if err := CheckPrepared(ctx, dir, developed, stage); err != nil {
				t.Fatal(err)
			}
			upstream = export(dir, job)
			if upstream.s.Head != developed {
				t.Fatalf("%s exported %s, expected %s", stage, upstream.s.Head, developed)
			}
			put(filepath.Join(dir, "web/other"), []byte("changed"))
			run(dir, "add", "web/other")
			run(dir, "commit", "-qm", "change after preparation")
			if CheckPrepared(ctx, dir, developed, stage) == nil {
				t.Fatalf("%s accepted a rebuilt revision", stage)
			}
		}
	})

	if e := prepare(t.TempDir(), auth("narrow", "merge", []string{"web"}), branches); e == nil {
		t.Fatal("import permitted an upstream change outside the receiving grant")
	}
	t.Run("dependent developer reads accepted code and publishes only its own changes", func(t *testing.T) {
		dir := t.TempDir()
		a := auth("dependent", "develop", []string{"web"})
		if err := prepare(dir, a, branches[:1]); err != nil {
			t.Fatal(err)
		}
		if got := run(dir, "rev-parse", "HEAD"); got != branches[0].s.Head {
			t.Fatalf("development started at %s, want frozen commit %s", got, branches[0].s.Head)
		}
		if b, err := os.ReadFile(filepath.Join(dir, "relay/feature")); err != nil || string(b) != "relay" {
			t.Fatalf("accepted code missing: %q, %v", b, err)
		}
		if _, _, err := Export(ctx, dir, a); err == nil {
			t.Fatal("published upstream code without a development commit")
		}
		put(filepath.Join(dir, "web/client"), []byte("client"))
		run(dir, "add", "web/client")
		run(dir, "commit", "-qm", "build client against upstream")
		client := export(dir, a)
		var manifest Manifest
		if err := json.Unmarshal(client.files[ManifestID], &manifest); err != nil || manifest.Prepared != branches[0].s.Head || len(manifest.Inputs) != 1 ||
			manifest.Inputs[0].SubmissionID != branches[0].s.Submission || manifest.Inputs[0].Head != branches[0].s.Head {
			t.Fatalf("development provenance missing: %+v, %v", manifest, err)
		}
		received := t.TempDir()
		if err := prepare(received, auth("consumer", "merge", all), []output{client}); err != nil {
			t.Fatal(err)
		}
		run(received, "merge-base", "--is-ancestor", branches[0].s.Head, "HEAD")
		if b, err := os.ReadFile(filepath.Join(received, "relay/feature")); err != nil || string(b) != "relay" {
			t.Fatalf("upstream lost on re-export: %q, %v", b, err)
		}
		put(filepath.Join(dir, ".claude/settings.local.json"), []byte("real uncommitted settings"))
		if _, _, err := Export(ctx, dir, a); !errors.Is(err, ErrUncommitted) {
			t.Fatal("export ignored a real untracked settings file")
		}
		if err := os.Remove(filepath.Join(dir, ".claude/settings.local.json")); err != nil {
			t.Fatal(err)
		}
		put(filepath.Join(dir, "web/client"), []byte("uncommitted change"))
		if _, _, err := Export(ctx, dir, a); !errors.Is(err, ErrUncommitted) {
			t.Fatalf("tracked modification lost: %v", err)
		}
		run(dir, "restore", "web/client")
		local := filepath.Join(dir, ".pocketctl-inputs", digest([]byte(a.CallID)), "inputs.json")
		original, err := os.ReadFile(local)
		if err != nil {
			t.Fatal(err)
		}
		put(local, bytes.ReplaceAll(original, []byte(branches[0].s.Head), []byte(client.s.Head)))
		if _, _, err := Export(ctx, dir, a); err == nil || !strings.Contains(err.Error(), "hash") {
			t.Fatalf("export trusted rewritten frozen metadata: %v", err)
		}
		put(local, original)
		put(filepath.Join(dir, "relay/feature"), []byte("changed contract"))
		run(dir, "add", "relay/feature")
		run(dir, "commit", "-qm", "alter read-only input")
		run(dir, "revert", "--no-edit", "HEAD")
		if _, _, err := Export(ctx, dir, a); !errors.Is(err, ErrOutsideGrant) {
			t.Fatalf("export allowed a reverted write to an inherited path: %v", err)
		}
		legacy := branches[1]
		legacy.s.InputHeads = []string{branches[0].s.Head}
		if err := prepare(t.TempDir(), auth("legacy-reader", "develop", all), []output{legacy}); err == nil {
			t.Fatal("accepted a legacy development bundle missing its frozen parent")
		}
	})
	t.Run("parallel frozen inputs and a document are reproducible on the next machine", func(t *testing.T) {
		doc := output{s: source{Step: "design", Call: "doc-call", Attempt: "doc-attempt", Submission: "doc-submission"}}
		ordered := []output{branches[0], doc, branches[1]}
		dir := t.TempDir()
		a := auth("mobile-dependent", "develop", []string{"ios"})
		if err := prepare(dir, a, ordered); err != nil {
			t.Fatal(err)
		}
		prepared := run(dir, "rev-parse", "HEAD")
		for _, upstream := range []output{branches[0], branches[1]} {
			run(dir, "merge-base", "--is-ancestor", upstream.s.Head, prepared)
		}
		put(filepath.Join(dir, "ios/client"), []byte("mobile"))
		run(dir, "add", "ios/client")
		run(dir, "commit", "-qm", "implement mobile")
		mobile := export(dir, a)
		receiver := t.TempDir()
		if err := prepare(receiver, auth("three-inputs", "merge", all), []output{mobile}); err != nil {
			t.Fatal(err)
		}
		run(receiver, "merge-base", "--is-ancestor", prepared, "HEAD")
		mobile.s.InputHeads[0] = branches[2].s.Head
		if err := prepare(t.TempDir(), auth("wrong-parent", "merge", all), []output{mobile}); err == nil {
			t.Fatal("accepted different frozen parent revisions")
		}
	})
	merge := auth("merge", "merge", all)
	merged := t.TempDir()
	if e := prepare(merged, merge, branches); e != nil {
		t.Fatal(e)
	}
	for _, p := range all {
		if _, e := os.Stat(filepath.Join(merged, p, "feature")); e != nil {
			t.Fatal(e)
		}
	}
	verified := t.TempDir()
	accept := auth("verify", "verify", all)
	integrated := export(merged, merge)
	if e := prepare(verified, accept, []output{integrated}); e != nil {
		t.Fatal(e)
	}
	if run(verified, "rev-parse", "HEAD") != integrated.s.Head || run(repo, "rev-parse", "HEAD") != base || run(repo, "status", "--porcelain") != "" {
		t.Fatal("checkout identity changed")
	}
	integrated.files[BundleID] = []byte("damaged")
	if e := prepare(t.TempDir(), accept, []output{integrated}); e == nil {
		t.Fatal("import accepted corrupted bundle")
	}
	var competing []output
	for _, name := range []string{"left", "right"} {
		dir := t.TempDir()
		a := auth(name, "develop", []string{"web"})
		if e := prepare(dir, a, nil); e != nil {
			t.Fatal(e)
		}
		put(filepath.Join(dir, "web", "shared"), []byte(name))
		run(dir, "add", "web")
		run(dir, "commit", "-qm", name)
		competing = append(competing, export(dir, a))
	}
	mergeError := prepare(t.TempDir(), auth("conflict", "merge", all), competing)
	if mergeError == nil || !strings.Contains(mergeError.Error(), "web/shared") {
		t.Fatalf("expected conflict path, got %v", mergeError)
	}
	public, err := json.Marshal(mergeError)
	if err != nil || !bytes.Contains(public, []byte("web/shared")) || !bytes.Contains(public, []byte(competing[0].s.Submission)) || !bytes.Contains(public, []byte(competing[1].s.Submission)) {
		t.Fatalf("merge error lost public path or either contributing submission: %s", public)
	}
	dir := t.TempDir()
	a := auth("large", "develop", []string{"web"})
	if e := prepare(dir, a, nil); e != nil {
		t.Fatal(e)
	}
	payload := make([]byte, maxBundle+4096)
	if _, e := rand.Read(payload); e != nil {
		t.Fatal(e)
	}
	put(filepath.Join(dir, "web", "large"), payload)
	run(dir, "add", "web")
	run(dir, "commit", "-qm", "large")
	if _, _, e := Export(ctx, dir, a); !errors.Is(e, sessiondocument.ErrArtifactTooLarge) {
		t.Fatalf("oversized Git bundle: %v", e)
	}

}

func TestOwnerGrantInventory(t *testing.T) {
	ctx := context.Background()
	repo, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "--quiet", "--template="}, {"commit", "--allow-empty", "-qm", "base"}} {
		if _, e := git(ctx, repo, args...); e != nil {
			t.Fatal(e)
		}
	}
	head, e := git(ctx, repo, "rev-parse", "HEAD")
	if e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(t.TempDir(), "team-code-workspaces.json")
	grant := localGrant{Provider: "codex", Directory: repo, RequireSandbox: true, TeamCodeGrant: protocol.TeamCodeGrant{TeamID: "team", OfferID: "offer", TeamCodeScope: protocol.TeamCodeScope{Repository: "team/project", BaseSHA: strings.TrimSpace(string(head)), Paths: []string{"web"}, Tools: []string{"git"}}}}
	write := func() {
		t.Helper()
		data, e := json.Marshal([]localGrant{grant})
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(path, data, 0600); e != nil {
			t.Fatal(e)
		}
	}
	write()
	allows := func(path string) error {
		if path == repo {
			return nil
		}
		return os.ErrPermission
	}
	first := readGrants(ctx, path, "codex", allows)
	if len(first) != 1 {
		t.Fatal("authorized repository was not advertised")
	}
	wire, _ := json.Marshal(first[0].TeamCodeGrant)
	if strings.Contains(string(wire), repo) {
		t.Fatal("local path disclosed")
	}
	grant.Paths = []string{"ios"}
	write()
	next := readGrants(ctx, path, "codex", allows)
	if len(next) != 1 || next[0].GrantRevision == first[0].GrantRevision {
		t.Fatal("scope change did not fence the old grant")
	}
	if len(readGrants(ctx, path, "codex", func(string) error { return os.ErrPermission })) != 0 {
		t.Fatal("repository outside allowlist advertised")
	}
	if e := os.Chmod(path, 0644); e != nil {
		t.Fatal(e)
	}
	if len(readGrants(ctx, path, "codex", allows)) != 0 {
		t.Fatal("nonprivate grant file accepted")
	}
}
