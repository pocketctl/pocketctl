//go:build windows

package watcher

import (
	"context"
	"errors"
	"unsafe"

	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/shirou/gopsutil/v3/process"
	"golang.org/x/sys/windows"
)

// Toolhelp supplies executable names even for system processes that the
// current user cannot open. Only Codex candidates need deeper inspection.
func ListNativeCodexTerminals() ([]platform.ProcessSnapshot, error) {
	h, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(h)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	var terminals []platform.ProcessSnapshot
	for err = windows.Process32First(h, &entry); err == nil; err = windows.Process32Next(h, &entry) {
		if !isCodexExecutable(windows.UTF16ToString(entry.ExeFile[:])) {
			continue
		}
		snapshot, inspectErr := platform.InspectProcess(context.Background(), int(entry.ProcessID))
		if inspectErr != nil {
			return nil, inspectErr
		}
		if isNativeCodexTerminalInvocation(snapshot.Args) {
			p := process.Process{Pid: int32(entry.ProcessID)}
			snapshot.CWD, _ = p.Cwd()
			terminals = append(terminals, snapshot)
		}
	}
	if !errors.Is(err, windows.ERROR_NO_MORE_FILES) {
		return nil, err
	}
	return terminals, nil
}
