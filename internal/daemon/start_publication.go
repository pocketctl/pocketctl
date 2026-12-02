package daemon

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/pocketctl/pocketctl/internal/config"
)

// PublishDaemonStart commits the initial state, security policy and PID only
// after admission. The caller holds all instance locks. The lifecycle lock
// excludes a new stop generation until the complete publication is visible.
func PublishDaemonStart(state *DaemonState, policy config.DaemonSecurityPolicy, replacement bool, observed *StopIntent) (result error) {
	lock, err := acquireLifecycleLock()
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := validateStartIntent(replacement, observed); err != nil {
		return err
	}
	policyPath, err := config.DaemonSecurityPolicyPath()
	if err != nil {
		return err
	}
	// Each writer replaces its own file. Save previous bytes and permissions
	// so a failure at a later step (including consuming the stop marker) can
	// roll back earlier writes while both locks still belong to this start.
	writes := []struct {
		path  string
		write func() error
	}{
		{policyPath, func() error { return config.SaveDaemonSecurityPolicy(policy) }},
		{StatePath(), func() error { return WriteState(state) }},
		{PIDPath(), func() error { return WritePID(state.PID) }},
	}
	for _, w := range writes {
		backup, err := backupStartupFile(w.path)
		if err != nil {
			return err
		}
		// The deferred closures see the named return value, including failures
		// from later iterations.
		defer func() {
			if result == nil {
				if backup != "" {
					_ = os.Remove(backup)
				}
				return
			}
			var rollback error
			if backup != "" {
				rollback = os.Rename(backup, w.path)
			} else if removeErr := os.Remove(w.path); !os.IsNotExist(removeErr) {
				rollback = removeErr
			}
			result = errors.Join(result, rollback)
		}()
		if err := w.write(); err != nil {
			return fmt.Errorf("publish %s: %w", filepath.Base(w.path), err)
		}
	}
	if observed != nil {
		return os.Remove(StopIntentPath())
	}
	return nil
}

// Backups stay on the same filesystem so restoration is a single rename.
func backupStartupFile(path string) (string, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("invalid startup file %s", path)
	}
	src, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer src.Close()
	dst, err := os.CreateTemp(filepath.Dir(path), ".daemon-start-backup-*")
	if err != nil {
		return "", err
	}
	if _, err = io.Copy(dst, src); err == nil {
		err = dst.Chmod(info.Mode().Perm())
	}
	err = errors.Join(err, dst.Close())
	if err != nil {
		_ = os.Remove(dst.Name())
		return "", err
	}
	return dst.Name(), nil
}
