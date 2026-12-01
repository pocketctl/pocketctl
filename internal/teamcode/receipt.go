package teamcode

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"unicode"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

var ErrPreparation = errors.New("code workspace preparation failed")

// A Git index with unmerged entries establishes a conflict. Read changed paths
// from the authenticated input commits, never by parsing translated Git stderr.
type MergeConflict struct {
	protocol.TeamCodeConflict
}

func (e *MergeConflict) Error() string {
	names := make([]string, 0, len(e.Paths))
	for _, p := range e.Paths {
		names = append(names, p.Path)
	}
	return "code merge conflict: " + strings.Join(names, ", ")
}

func readMergeConflict(ctx context.Context, dir string, code *protocol.TeamCodeStep, imported []source) *MergeConflict {
	unmerged, err := git(ctx, dir, "diff", "--name-only", "--diff-filter=U", "-z")
	if err != nil || len(unmerged) == 0 {
		return nil
	}
	conflict := &MergeConflict{protocol.TeamCodeConflict{Paths: []protocol.TeamCodeConflictPath{}}}
	byPath := make(map[string]int)
	for _, name := range bytes.Split(bytes.TrimSuffix(unmerged, []byte{0}), []byte{0}) {
		path := string(name)
		if len(conflict.Paths) >= 32 || len(name) > 512 || !safeTreePath(path) || strings.IndexFunc(path, func(r rune) bool { return unicode.In(r, unicode.Cf) }) >= 0 || !covered(code.Paths, path) {
			conflict.Truncated = true
			continue
		}
		byPath[path] = len(conflict.Paths)
		conflict.Paths = append(conflict.Paths, protocol.TeamCodeConflictPath{Path: path, SubmissionIDs: []string{}})
	}
	for _, input := range imported {
		changed, err := git(ctx, dir, "diff", "--name-only", "--no-renames", "-z", code.BaseSHA, input.Head)
		if err != nil {
			// With incomplete repository evidence do not single out an owner.
			for i := range conflict.Paths {
				conflict.Paths[i].SubmissionIDs = []string{}
			}
			break
		}
		for _, name := range bytes.Split(bytes.TrimSuffix(changed, []byte{0}), []byte{0}) {
			if i, ok := byPath[string(name)]; ok {
				conflict.Paths[i].SubmissionIDs = append(conflict.Paths[i].SubmissionIDs, input.Submission)
			}
		}
	}
	return conflict
}

func WorkspaceReceipt(auth *protocol.CollaborationAuthorization, result error) *protocol.TeamCodeWorkspaceReceipt {
	if auth == nil || auth.Delivery == nil || auth.Delivery.Code == nil || auth.Delivery.AttemptID == "" || auth.Delivery.Code.LeaseGeneration <= 0 {
		return nil
	}
	receipt := &protocol.TeamCodeWorkspaceReceipt{AttemptID: auth.Delivery.AttemptID, LeaseGeneration: auth.Delivery.Code.LeaseGeneration, Phase: "prepared"}
	if result == nil {
		return receipt
	}
	if !errors.Is(result, ErrPreparation) {
		return nil
	}
	receipt.Phase = "prepare_failed"
	var conflict *MergeConflict
	if errors.As(result, &conflict) {
		receipt.Conflict = &conflict.TeamCodeConflict
	}
	return receipt
}
