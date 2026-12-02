//go:build darwin

package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"
)

// PrepareLaunchAgentUpdate returns a supervisor-owned restart only for the
// loaded job that owns the verified daemon. A standalone daemon needs none.
func PrepareLaunchAgentUpdate(pid int, executable string) (func() error, error) {
	path, err := plistPath()
	if err != nil {
		return nil, err
	}
	return prepareLaunchAgentUpdate(path, fmt.Sprintf("gui/%d", os.Getuid()), Label, pid, executable)
}

func prepareLaunchAgentUpdate(path, domain, label string, pid int, executable string) (func() error, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("invalid LaunchAgent file %s", path)
	}
	target := domain + "/" + label
	ctx, cancel := context.WithTimeout(context.Background(), statusQueryTimeout)
	defer cancel()
	out, err := launchctlPrintCommand(ctx, target)
	if err != nil {
		if ctx.Err() == nil && launchctlServiceNotLoaded(string(out)) {
			return nil, nil
		}
		return nil, fmt.Errorf("query %s: %w", target, err)
	}
	live := parseLaunchctlPrint(string(out))
	if !live.Running || live.PID != pid {
		return nil, fmt.Errorf("loaded LaunchAgent %s (PID %d) does not own verified daemon PID %d", target, live.PID, pid)
	}
	previous, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	updated, err := updatedLaunchAgentPlist(previous, label, executable)
	if err != nil {
		return nil, err
	}
	return func() error {
		current, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if !bytes.Equal(current, previous) {
			return fmt.Errorf("LaunchAgent changed during update: %s", path)
		}
		// KeepAlive may already have launched the new binary. Without -k,
		// kickstart also works for a scheduled job and leaves a live one alone.
		if bytes.Equal(previous, updated) && live.ProgramPath == executable {
			return runUpdateLaunchctl("kickstart", target)
		}
		// A pinned or cached old path requires reloading the definition.
		if err := runUpdateLaunchctl("bootout", target); err != nil {
			return err
		}
		if !bytes.Equal(previous, updated) {
			if err := writeLaunchAgentPlist(path, updated, info.Mode().Perm()); err != nil {
				return errors.Join(err, runUpdateLaunchctl("bootstrap", domain, path))
			}
		}
		if err := runUpdateLaunchctl("bootstrap", domain, path); err != nil {
			// Restore the installed job and try its original definition once.
			if revert := writeLaunchAgentPlist(path, previous, info.Mode().Perm()); revert != nil {
				return errors.Join(err, revert)
			}
			return errors.Join(err, runUpdateLaunchctl("bootstrap", domain, path))
		}
		return nil
	}, nil
}

func runUpdateLaunchctl(args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/launchctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("launchctl %v: %w (%s)", args, err, bytes.TrimSpace(out))
	}
	return nil
}

// plutil preserves additional keys, argument order, environment and policy.
// Only the executable in a native PocketCtl foreground job may be retargeted.
func updatedLaunchAgentPlist(original []byte, label, executable string) ([]byte, error) {
	convert := func(input []byte, args ...string) ([]byte, error) {
		cmd := exec.Command("/usr/bin/plutil", append(args, "-o", "-", "--", "-")...)
		cmd.Stdin = bytes.NewReader(input)
		return cmd.Output()
	}
	raw, err := convert(original, "-convert", "json")
	if err != nil {
		return nil, fmt.Errorf("read LaunchAgent plist: %w", err)
	}
	var job struct {
		Label, Program   string
		ProgramArguments []string
	}
	if err := json.Unmarshal(raw, &job); err != nil {
		return nil, err
	}
	args := job.ProgramArguments
	if job.Label != label || len(args) < 4 || args[1] != "daemon" || args[2] != "start" ||
		!slices.Contains(args[3:], "--foreground") || (job.Program != "" && job.Program != args[0]) || !filepath.IsAbs(executable) {
		return nil, fmt.Errorf("unexpected PocketCtl LaunchAgent definition for %s", label)
	}
	if args[0] == executable {
		return original, nil
	}
	// Replace the array as a whole: some plutil versions insert at a numeric
	// key path even with -replace, leaving the old executable as argv[1].
	args[0] = executable
	argv, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	updated, err := convert(original, "-replace", "ProgramArguments", "-json", string(argv))
	if err == nil && job.Program != "" {
		updated, err = convert(updated, "-replace", "Program", "-string", executable)
	}
	return updated, err
}

func writeLaunchAgentPlist(path string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".launchagent-update-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
