//go:build !darwin

package platform

import (
	"context"
	"math"
	"strconv"
	"testing"
)

func TestSnapshotPIDBounds(t *testing.T) {
	for _, pid := range []int{1, math.MaxInt32} {
		if id, err := snapshotPID(pid); err != nil || int(id) != pid {
			t.Fatalf("pid %d converted to %d: %v", pid, id, err)
		}
	}
	invalid := []int{-1, 0}
	if strconv.IntSize > 32 {
		aboveLimit := int64(math.MaxInt32) + 1
		invalid = append(invalid, int(aboveLimit), math.MaxInt)
	}
	for _, pid := range invalid {
		if _, err := snapshotPID(pid); err == nil {
			t.Fatalf("accepted invalid pid %d", pid)
		}
		if _, err := InspectProcess(context.Background(), pid); err == nil {
			t.Fatalf("inspected invalid pid %d", pid)
		}
		if home, dir := ProcessRuntimePaths(pid); home != "" || dir != "" {
			t.Fatalf("returned paths for invalid pid %d", pid)
		}
	}
}
