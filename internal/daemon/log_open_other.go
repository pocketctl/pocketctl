//go:build !darwin && !linux && !windows

package daemon

import (
	"context"
	"errors"
	"os"
)

// Leave logs alone when we cannot identify live writers on this platform.
func openLogFiles(context.Context, string) (func(os.FileInfo) bool, error) {
	return nil, errors.ErrUnsupported
}
