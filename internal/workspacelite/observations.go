package workspacelite

import (
	"context"
	"encoding/json"
)

// Observations returns a bounded slice of the authenticated local query journal.
// It does not run the skill, settle test calls or infer an external check.
type Observations struct {
	Snapshot  Snapshot `json:"snapshot"`
	Results   []Result `json:"results"`
	Partial   bool     `json:"partial"`
	Truncated bool     `json:"truncated"`
}

const observationLimit = 64

func (b *Client) Observations(ctx context.Context, id string) (Observations, error) {
	var out Observations
	snap, err := b.Check(ctx, id)
	if err != nil {
		return out, err
	}
	if len(snap.Versions) == 0 || len(snap.Versions) > 8 {
		return out, ErrDenied
	}
	j, err := b.service.open(snap.Root)
	if err != nil {
		return out, err
	}
	defer j.Close()
	rows, err := j.QueryContext(ctx, "SELECT request,payload FROM operations WHERE owner=? AND workspace=? ORDER BY rowid DESC LIMIT ?", b.user, id, observationLimit+1)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	latest := map[string]Call{}
	for n := 0; rows.Next(); n++ {
		if n == observationLimit {
			out.Truncated = true
			break
		}
		var key string
		var data []byte
		var c Call
		if rows.Scan(&key, &data) != nil || json.Unmarshal(data, &c) != nil || key == "" || key != c.Request || c.Workspace != id {
			return out, ErrDenied
		}
		if c.Session != snap.Session || c.Daemon != snap.Daemon || c.Requirement != snap.Requirement || c.Environment != snap.Environment {
			continue
		}
		if _, exists := latest[c.Repository]; !exists {
			latest[c.Repository] = c
		}
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	if err = rows.Close(); err != nil {
		return out, err
	}
	out.Snapshot = snap
	out.Results = []Result{}
	for _, v := range snap.Versions {
		c, ok := latest[v.ID]
		// Never fall through a newer incomplete, stale or unsupported operation.
		if !ok || c.Target.Repo != v.Repo || c.Skill.Mode != "query" || c.Revision != snap.Revision {
			out.Partial = true
			continue
		}
		r, err := b.Read(ctx, id, c.Request)
		if err != nil {
			return Observations{}, err
		}
		if r.Call.Fingerprint() != c.Fingerprint() {
			return Observations{}, ErrChanged
		}
		out.Results = append(out.Results, r)
	}
	fresh, err := b.Check(ctx, id)
	if err != nil || fresh.Token != snap.Token || fresh.Revision != snap.Revision {
		return Observations{}, ErrChanged
	}
	out.Partial = out.Partial || out.Truncated
	return out, nil
}
