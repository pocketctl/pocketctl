package session

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/process"
)

func codexResidentBytes(ctx context.Context, pid int, identity string) *uint64 {
	if identity == "" || !codexProcessBirthMatches(pid, identity) {
		return nil
	}
	p, err := process.NewProcessWithContext(ctx, int32(pid))
	if err != nil {
		return nil
	}
	m, err := p.MemoryInfoWithContext(ctx)
	if err != nil || m == nil || !codexProcessBirthMatches(pid, identity) {
		return nil
	}
	return &m.RSS
}

func codexStorageStatus(ctx context.Context) *agentcontrol.CodexStorageStatus {
	base := filepath.Dir(daemon.CodexAppServerStatePath())
	var out agentcontrol.CodexStorageStatus
	if usage, err := disk.UsageWithContext(ctx, base); err == nil {
		out.AvailableBytes = &usage.Free
	}
	if total, err := codexCacheBytes(ctx, base); err == nil {
		out.CacheBytes = &total
	}
	return &out
}

// Count logical bytes of distinct regular files. Symlinks can point at the
// live installation or outside the store and must never expand the inventory.
func codexCacheBytes(ctx context.Context, base string) (uint64, error) {
	var total uint64
	bySize := make(map[int64][]os.FileInfo)
	for _, name := range []string{"codex-terminal-clients", "codex-terminal-releases"} {
		root := filepath.Join(base, name)
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if path == root && errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if !d.Type().IsRegular() {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			if info.Size() <= 0 {
				return nil
			}
			for _, other := range bySize[info.Size()] {
				if os.SameFile(info, other) {
					return nil
				}
			}
			bySize[info.Size()] = append(bySize[info.Size()], info)
			total += uint64(info.Size())
			return nil
		})
		if err != nil {
			return 0, err
		}
	}
	return total, nil
}
