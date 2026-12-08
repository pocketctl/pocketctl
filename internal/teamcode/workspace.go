package teamcode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/sessiondocument"
)

const BundleID = "team-code-bundle"
const ManifestID = "team-code-manifest"
const BundleMIME = "application/x-git-bundle"
const maxBundle = 2 << 20

var ErrUncommitted = errors.New("commit all code changes before publishing")
var ErrOutsideGrant = errors.New("code path outside grant")

type Manifest struct {
	Scope      *protocol.TeamCodeStep `json:"scope"`
	Repository string                 `json:"repository"`
	Base       string                 `json:"base_sha"`
	Prepared   string                 `json:"prepared_sha,omitempty"`
	Inputs     []frozenRevision       `json:"code_inputs,omitempty"`
	Head       string                 `json:"head_sha"`
	Call       string                 `json:"source_call_id"`
	Attempt    string                 `json:"attempt_id"`
	SHA256     string                 `json:"bundle_sha256"`
	Bytes      int                    `json:"bundle_bytes"`
}
type frozenRevision struct {
	protocol.TeamCodeDependency
	Head string `json:"code_revision"`
}
type source struct {
	Step       string                          `json:"step_id"`
	Call       string                          `json:"source_call_id"`
	Attempt    string                          `json:"attempt_id"`
	Submission string                          `json:"submission_id"`
	Head       string                          `json:"code_revision"`
	Code       *protocol.TeamCodeStep          `json:"code"`
	InputHeads []string                        `json:"code_input_heads,omitempty"`
	Artifacts  []protocol.TeamDeliveryArtifact `json:"artifacts"`
}

func digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

// Validate every introduced commit, including changes subsequently reverted.
func safeTreePath(name string) bool {
	if !utf8.ValidString(name) || len(name) > 4096 || strings.Contains(name, "\\") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false
	}
	for _, part := range strings.Split(strings.ToLower(name), "/") {
		if part == "" || part == "." || part == ".." || part == ".git" || strings.HasPrefix(part, ".pocketctl") {
			return false
		}
	}
	return true
}
func checkHistory(ctx context.Context, dir, base, head string, paths []string) error {
	if !sha.MatchString(base) || !sha.MatchString(head) {
		return fmt.Errorf("invalid code SHA")
	}
	if _, err := git(ctx, dir, "merge-base", "--is-ancestor", base, head); err != nil {
		return fmt.Errorf("code head does not descend from base")
	}
	revs, err := git(ctx, dir, "rev-list", "--max-count=1025", base+".."+head)
	if err != nil {
		return err
	}
	commits := strings.Fields(string(revs))
	if len(commits) > 1024 {
		return fmt.Errorf("code history exceeds 1024 commits")
	}
	for _, rev := range commits {
		if _, err := git(ctx, dir, "merge-base", "--is-ancestor", base, rev); err != nil {
			return fmt.Errorf("code history contains unrelated ancestry")
		}
		changes, err := git(ctx, dir, "diff-tree", "--no-commit-id", "--raw", "--no-renames", "-m", "-r", "-z", rev)
		if err != nil {
			return err
		}
		entries := bytes.Split(changes, []byte{0})
		for i := 0; i+1 < len(entries); i += 2 {
			fields := strings.Fields(string(entries[i]))
			name := string(entries[i+1])
			if len(fields) != 5 || !safeTreePath(name) || paths != nil && !covered(paths, name) {
				return fmt.Errorf("%w: %q", ErrOutsideGrant, name)
			}
			for _, mode := range []string{strings.TrimPrefix(fields[0], ":"), fields[1]} {
				if mode != "000000" && mode != "100644" && mode != "100755" {
					return fmt.Errorf("unsupported Git entry: %q", name)
				}
			}
		}
	}
	return nil
}

// Prepare uses a new repository in the attempt directory and never writes to the owner's checkout.
// Export operates on the isolated attempt repository. Reject redirections and
// user-defined Git commands before invoking repository-aware plumbing.
func checkRepository(ctx context.Context, dir string) error {
	root, e := filepath.EvalSymlinks(dir)
	if e != nil {
		return e
	}
	metadata := filepath.Join(root, ".git")
	canonical, e := filepath.EvalSymlinks(metadata)
	if e != nil || canonical != metadata {
		return fmt.Errorf("code workspace Git directory changed")
	}
	for _, f := range []string{"commondir", "objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow"} {
		if _, e := os.Lstat(filepath.Join(metadata, f)); !errors.Is(e, os.ErrNotExist) {
			return fmt.Errorf("unsupported Git metadata %s", f)
		}
	}
	if e := filepath.WalkDir(metadata, func(_ string, entry fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink in Git metadata")
		}
		return ctx.Err()
	}); e != nil {
		return e
	}
	names, e := git(ctx, dir, "config", "--no-includes", "--file", filepath.Join(metadata, "config"), "--name-only", "--list")
	if e != nil {
		return e
	}
	for _, name := range strings.Fields(string(names)) {
		switch name {
		case "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "core.ignorecase", "core.precomposeunicode", "core.symlinks", "user.name", "user.email":
		default:
			return fmt.Errorf("unsupported code workspace Git config: %s", name)
		}
	}
	return nil
}
func Head(ctx context.Context, dir string) (string, error) {
	if e := checkRepository(ctx, dir); e != nil {
		return "", e
	}
	raw, e := git(ctx, dir, "rev-parse", "HEAD")
	if e != nil {
		return "", e
	}
	head := strings.TrimSpace(string(raw))
	if !sha.MatchString(head) {
		return "", fmt.Errorf("invalid Git HEAD")
	}
	return head, nil
}
func fixedRevision(kind string) bool {
	return kind == "verify" || kind == "staging" || kind == "production"
}

func CheckPrepared(ctx context.Context, dir, prepared, kind string) error {
	head, e := Head(ctx, dir)
	if e != nil {
		return e
	}
	if !sha.MatchString(prepared) || fixedRevision(kind) && prepared != head {
		return fmt.Errorf("code differs from the prepared revision")
	}
	_, e = git(ctx, dir, "merge-base", "--is-ancestor", prepared, head)
	return e
}

// Recheck the canonical input bytes when reopening a workspace for export.
// Files in the attempt's working tree can have been edited by the Agent.
func frozenSources(dir, prefix string, a *protocol.CollaborationAuthorization) ([]source, error) {
	raw, err := sessiondocument.ReadExplicitArtifact(dir, prefix+"inputs.json", 512<<10)
	if err != nil {
		return nil, err
	}
	var local struct {
		InputHash string          `json:"input_hash"`
		Call      string          `json:"call_id"`
		Attempt   string          `json:"attempt_id"`
		Inputs    json.RawMessage `json:"inputs"`
	}
	var sources []source
	if json.Unmarshal(raw, &local) != nil || local.Call != a.CallID || local.Attempt != a.Delivery.AttemptID || json.Unmarshal(local.Inputs, &sources) != nil || sources == nil {
		return nil, fmt.Errorf("code input identity mismatch")
	}
	c := a.Delivery.Code
	if c.InputHash != "" {
		if c.InputHash != local.InputHash || c.InputHash != digest(local.Inputs) || len(c.Upstream) != len(sources) {
			return nil, fmt.Errorf("code input hash or count differs from reservation")
		}
		for i, ref := range c.Upstream {
			up := sources[i]
			if ref.StepID != up.Step || ref.AttemptID != up.Attempt || ref.SubmissionID != up.Submission {
				return nil, fmt.Errorf("code input selection differs from reservation")
			}
		}
	}
	return sources, nil
}

// The same frozen SHAs, in plan order, yield the same integration commit on
// the developer and on every consumer. No Agent-provided commit can become
// the boundary that exempts inherited paths from the developer's write grant.
func developmentBase(ctx context.Context, dir, base string, inputs []string) (string, error) {
	head := base
	for _, next := range inputs {
		if !sha.MatchString(next) {
			return "", fmt.Errorf("invalid frozen code revision")
		}
		if _, err := git(ctx, dir, "merge-base", "--is-ancestor", base, next); err != nil {
			return "", fmt.Errorf("frozen input does not descend from the repository baseline")
		}
		if _, err := git(ctx, dir, "merge-base", "--is-ancestor", head, next); err == nil {
			head = next
			continue
		}
		if _, err := git(ctx, dir, "merge-base", "--is-ancestor", next, head); err == nil {
			continue
		}
		tree, err := gitCommand(ctx, dir, "merge-tree", "--write-tree", "--name-only", head, next).Output()
		if err != nil {
			return "", fmt.Errorf("integrating frozen commit %s: %w: %.1024s", next, err, tree)
		}
		date, err := git(ctx, dir, "show", "-s", "--no-notes", "--format=%cI", next)
		if err != nil {
			return "", err
		}
		// commit-tree needs a stable timestamp and does not move HEAD.
		stamp := strings.TrimSpace(string(date))
		cmd := gitCommand(ctx, dir, "commit-tree", strings.TrimSpace(string(tree)), "-p", head, "-p", next, "-m", "Integrate frozen Team development inputs")
		cmd.Env = append(cmd.Env, "GIT_AUTHOR_DATE="+stamp, "GIT_COMMITTER_DATE="+stamp)
		merged, err := cmd.Output()
		if err != nil {
			return "", fmt.Errorf("creating frozen integration commit: %w", err)
		}
		head = strings.TrimSpace(string(merged))
	}
	return head, nil
}

func Prepare(ctx context.Context, dir, repo string, a *protocol.CollaborationAuthorization) error {
	c := a.Delivery.Code
	if len(c.Paths) == 0 {
		return fmt.Errorf("missing code write grant")
	}
	if rel, e := filepath.Rel(repo, dir); e != nil || !filepath.IsAbs(dir) || rel == "." || rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("configure a daemon workspace root outside the granted repository")
	}
	prefix := ".pocketctl-inputs/" + digest([]byte(a.CallID)) + "/"
	sources, err := frozenSources(dir, prefix, a)
	if err != nil {
		return err
	}
	if _, e := os.Lstat(filepath.Join(dir, ".git")); !errors.Is(e, os.ErrNotExist) {
		return fmt.Errorf("code attempt already initialized")
	}
	if _, err = git(ctx, dir, "init", "--quiet", "--template="); err != nil {
		return err
	}
	if _, err = git(ctx, dir, "fetch", "--no-tags", "--no-recurse-submodules", "--", repo, c.BaseSHA); err != nil {
		return err
	}
	if _, err = git(ctx, dir, "checkout", "--detach", c.BaseSHA); err != nil {
		return err
	}
	if c.Kind == "develop" && len(sources) == 0 {
		return nil
	}
	if len(sources) == 0 || fixedRevision(c.Kind) && len(sources) != 1 {
		return fmt.Errorf("code step input count invalid")
	}
	temp, err := os.MkdirTemp("", "pocketctl-code-import-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	var inputHeads []string
	for index, s := range sources {
		if c.Kind == "develop" && s.Code == nil {
			continue // Non-code dependencies remain available as materialized files.
		}
		if s.Code == nil || s.Code.Repository != c.Repository || s.Code.BaseSHA != c.BaseSHA || len(s.Code.Paths) == 0 || !sha.MatchString(s.Head) {
			return fmt.Errorf("upstream repository or baseline mismatch")
		}
		read := func(id string) ([]byte, error) {
			for _, f := range s.Artifacts {
				if f.ID == id {
					key := s.Attempt + "/" + s.Submission + "/" + id
					b, e := sessiondocument.ReadExplicitArtifact(dir, prefix+"files/"+digest([]byte(key)), maxBundle)
					if e == nil && len(b) == f.ByteSize && digest(b) == f.SHA256 {
						return b, nil
					}
					break
				}
			}
			return nil, fmt.Errorf("invalid upstream artifact %s", id)
		}
		info, e := read(ManifestID)
		if e != nil {
			return e
		}
		bundle, e := read(BundleID)
		if e != nil {
			return e
		}
		var m Manifest
		if json.Unmarshal(info, &m) != nil || m.Scope == nil || m.Scope.GrantRevision != s.Code.GrantRevision || m.Scope.Repository != s.Code.Repository || m.Scope.BaseSHA != s.Code.BaseSHA || m.Scope.Kind != s.Code.Kind || !slices.Equal(m.Scope.Paths, s.Code.Paths) || !slices.Equal(m.Scope.Tools, s.Code.Tools) || m.Repository != c.Repository || m.Base != c.BaseSHA || m.Head != s.Head || m.Attempt != s.Attempt || m.Call != s.Call || m.Bytes != len(bundle) || m.SHA256 != digest(bundle) {
			return fmt.Errorf("invalid upstream Git manifest")
		}
		file := filepath.Join(temp, "upstream.bundle")
		if e = os.WriteFile(file, bundle, 0600); e != nil {
			return e
		}
		heads, e := git(ctx, dir, "bundle", "list-heads", file)
		if e != nil || strings.TrimSpace(string(heads)) != s.Head+" HEAD" {
			return fmt.Errorf("unexpected bundle ref")
		}
		if _, e = git(ctx, dir, "bundle", "verify", file); e != nil {
			return e
		}
		if _, e = git(ctx, dir, "fetch", "--no-tags", "--no-recurse-submodules", file, "HEAD"); e != nil {
			return e
		}
		writeBase := c.BaseSHA
		if len(s.InputHeads) > 0 {
			if s.Code.Kind != "develop" {
				return fmt.Errorf("invalid inherited development revisions")
			}
			for _, parent := range s.InputHeads {
				if !sha.MatchString(parent) {
					return fmt.Errorf("invalid frozen parent revision")
				}
				if _, e = git(ctx, dir, "merge-base", "--is-ancestor", parent, s.Head); e != nil {
					return fmt.Errorf("upstream submission is missing frozen commit %s", parent)
				}
			}
		}
		if m.Prepared != "" {
			if len(s.InputHeads) == 0 || len(m.Inputs) != len(s.InputHeads) {
				return fmt.Errorf("upstream development inputs differ from frozen inputs")
			}
			for i, input := range m.Inputs {
				if input.Head != s.InputHeads[i] {
					return fmt.Errorf("upstream development input revision differs from reservation")
				}
			}
			writeBase, e = developmentBase(ctx, dir, c.BaseSHA, s.InputHeads)
			if e != nil || writeBase != m.Prepared || writeBase == s.Head {
				return fmt.Errorf("upstream development base does not match frozen inputs")
			}
			// Inherited paths may be read across write grants, but every
			// introduced tree entry must still be safe to check out.
			if e = checkHistory(ctx, dir, c.BaseSHA, writeBase, nil); e != nil {
				return e
			}
		}
		if e = checkHistory(ctx, dir, writeBase, s.Head, s.Code.Paths); e != nil {
			return e
		}
		if c.Kind == "develop" {
			inputHeads = append(inputHeads, s.Head)
			continue
		}
		if e = checkHistory(ctx, dir, c.BaseSHA, s.Head, c.Paths); e != nil {
			return fmt.Errorf("upstream changes exceed this machine's grant: %w", e)
		}
		if fixedRevision(c.Kind) {
			_, e = git(ctx, dir, "checkout", "--detach", s.Head)
		} else {
			_, e = git(ctx, dir, "merge", "--no-ff", "--no-edit", s.Head)
		}
		if e != nil {
			if c.Kind == "merge" {
				if conflict := readMergeConflict(ctx, dir, c, sources[:index+1]); conflict != nil {
					return conflict
				}
			}
			return fmt.Errorf("integrating submission %s: %w", s.Submission, e)
		}
	}
	if c.Kind == "develop" && len(inputHeads) > 0 {
		prepared, err := developmentBase(ctx, dir, c.BaseSHA, inputHeads)
		if err != nil {
			return err
		}
		_, err = git(ctx, dir, "checkout", "--detach", prepared)
		return err
	}
	return nil
}
func Export(ctx context.Context, dir string, a *protocol.CollaborationAuthorization) (Manifest, []byte, error) {
	var m Manifest
	if e := checkRepository(ctx, dir); e != nil {
		return m, nil, e
	}
	c := a.Delivery.Code
	if len(c.Paths) == 0 {
		return m, nil, fmt.Errorf("missing code write grant")
	}
	state, e := git(ctx, dir, "status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pocketctl-inputs", ":(exclude).pocketctl-deliveries")
	if e != nil {
		return m, nil, e
	}
	if len(state) != 0 {
		return m, nil, ErrUncommitted
	}
	head, e := git(ctx, dir, "rev-parse", "HEAD")
	if e != nil {
		return m, nil, e
	}
	rev := strings.TrimSpace(string(head))
	writeBase := c.BaseSHA
	var codeInputs []frozenRevision
	if c.Kind == "develop" && len(c.Upstream) > 0 {
		sources, err := frozenSources(dir, ".pocketctl-inputs/"+digest([]byte(a.CallID))+"/", a)
		if err != nil {
			return m, nil, err
		}
		var heads []string
		for _, s := range sources {
			if s.Code != nil {
				heads = append(heads, s.Head)
				codeInputs = append(codeInputs, frozenRevision{protocol.TeamCodeDependency{StepID: s.Step, AttemptID: s.Attempt, SubmissionID: s.Submission}, s.Head})
			}
		}
		if len(heads) > 0 {
			writeBase, err = developmentBase(ctx, dir, c.BaseSHA, heads)
			if err != nil {
				return m, nil, err
			}
		}
	}
	if e = checkHistory(ctx, dir, writeBase, rev, c.Paths); e != nil {
		return m, nil, e
	}
	if rev == writeBase {
		return m, nil, fmt.Errorf("code attempt has no changes to deliver")
	}
	tmp, e := os.MkdirTemp("", "pocketctl-code-export-")
	if e != nil {
		return m, nil, e
	}
	defer os.RemoveAll(tmp)
	file := filepath.Join(tmp, "code.bundle")
	cmd := gitCommand(ctx, dir, "bundle", "create", "-", "HEAD", "^"+c.BaseSHA)
	pipe, e := cmd.StdoutPipe()
	if e != nil {
		return m, nil, e
	}
	if e = cmd.Start(); e != nil {
		return m, nil, e
	}
	b, readErr := io.ReadAll(io.LimitReader(pipe, maxBundle+1))
	if len(b) > maxBundle || readErr != nil {
		_ = cmd.Process.Kill()
	}
	_ = pipe.Close()
	waitErr := cmd.Wait()
	if len(b) > maxBundle {
		return m, nil, fmt.Errorf("Git bundle exceeds 2 MiB: %w", sessiondocument.ErrArtifactTooLarge)
	}
	if readErr != nil {
		return m, nil, readErr
	}
	if waitErr != nil {
		return m, nil, fmt.Errorf("creating Git bundle: %w", waitErr)
	}
	if e = os.WriteFile(file, b, 0600); e != nil {
		return m, nil, e
	}
	heads, e := git(ctx, dir, "bundle", "list-heads", file)
	if e != nil || strings.TrimSpace(string(heads)) != rev+" HEAD" {
		return m, nil, fmt.Errorf("code head changed during export")
	}
	m = Manifest{Scope: c, Repository: c.Repository, Base: c.BaseSHA, Head: rev, Call: a.CallID, Attempt: a.Delivery.AttemptID, SHA256: digest(b), Bytes: len(b)}
	if len(codeInputs) > 0 {
		m.Prepared, m.Inputs = writeBase, codeInputs
	}
	return m, b, nil
}
