package daemon

import (
	"context"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// A non-sharing handle conflicts with any active reader or writer. Treat
// inaccessible files as busy as well.
func openLogFiles(_ context.Context, dir string) (func(os.FileInfo) bool, error) {
	return func(fi os.FileInfo) bool {
		p, err := windows.UTF16PtrFromString(filepath.Join(dir, fi.Name()))
		if err != nil {
			return true
		}
		h, err := windows.CreateFile(p, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if err != nil {
			return true
		}
		windows.CloseHandle(h)
		return false
	}, nil
}
