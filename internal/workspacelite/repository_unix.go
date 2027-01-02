//go:build darwin || linux

package workspacelite

import (
	"context"
	"encoding/json"
	"time"
)

// RepositorySample is a body-free view for one registered repository. A match
// covers only the selected files and snapshot, never CI or the whole demand.
type RepositorySample struct {
	Repository string     `json:"repository_id"`
	Branch     string     `json:"branch"`
	Commit     string     `json:"commit_sha"`
	Tree       string     `json:"worktree"`
	Snapshot   string     `json:"snapshot_id"`
	Revision   string     `json:"revision"`
	Checked    string     `json:"checked_at"`
	Source     string     `json:"source"`
	Files      FilePacket `json:"files"`
}

func (r RepositorySample) complete() bool {
	raw, err := json.Marshal(r.Files.Manifest)
	return err == nil && r.Source == "host_git" && r.Revision != "" && r.Repository != "" && r.Branch != "" &&
		r.Snapshot != "" && fullSHA.MatchString(r.Commit) && r.Files.Manifest.Head == r.Commit &&
		r.Files.Text == nil && len(r.Files.Manifest.Files) > 0 && r.Files.Version == sampleSum(raw)
}

// RepositoryStatus compares authenticated observations from the same original
// scope. The caller separately authenticates both endpoints and delivery.
func (r RepositorySample) RepositoryStatus(pin *RepositorySample) string {
	if pin == nil || !pin.complete() || !r.complete() {
		return "material_only"
	}
	if pin.Snapshot != r.Snapshot || pin.Repository != r.Repository || pin.Revision != r.Revision ||
		pin.Branch != r.Branch || pin.Commit != r.Commit || pin.Tree != r.Tree || pin.Files.Version != r.Files.Version {
		return "stale"
	}
	return "current"
}

// SampleRepository is for registered multi-repo daemon sessions. The host
// supplies scope and live, never the wire request. For a terminal review use
// SampleFiles directly under the separate review authorization.
func (b *Client) SampleRepository(ctx context.Context, id, repo string, scope FileScope, live func() bool) (RepositorySample, error) {
	var none RepositorySample
	if scope.Preview || live == nil || ctx.Err() != nil || !live() {
		return none, ErrDenied
	}
	snap, err := b.Check(ctx, id)
	if err != nil {
		return none, err
	}
	var target Version
	for _, v := range snap.Versions {
		if v.ID == repo {
			target = v
		}
	}
	if target.State != "ready" || target.Path != scope.Root || snap.Daemon != scope.Host {
		return none, ErrDenied
	}
	auth := func() bool {
		if !live() {
			return false
		}
		g, e := b.host.resolve(ctx, b.user, id)
		return e == nil && digest(g.Binding) == digest(snap.Binding) && g.Policy.Allows(target.Path) == nil
	}
	p, err := SampleFiles(ctx, scope, auth)
	if err != nil {
		return none, err
	}
	latest, err := b.Check(ctx, id)
	if err != nil || ctx.Err() != nil || !live() {
		return none, ErrDenied
	}
	if latest.Token != snap.Token || p.Manifest.Head != target.Commit {
		return none, ErrChanged
	}
	// Git status can take time and cannot distinguish two dirty versions.
	final, err := SampleFiles(ctx, scope, auth)
	if err != nil {
		return none, err
	}
	if final.Version != p.Version {
		return none, ErrChanged
	}
	return RepositorySample{
		Repository: repo, Branch: target.Actual, Commit: target.Commit, Tree: target.Tree,
		Snapshot: snap.Token, Revision: snap.Revision, Checked: latest.Checked.Format(time.RFC3339Nano),
		Source: target.Source, Files: final,
	}, nil
}
