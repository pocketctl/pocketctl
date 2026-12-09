//go:build darwin

package transaction

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestDarwinDirectCutoverRechecksACLsAndQuarantine(t *testing.T) {
	base, r := directInstallFixture(t)
	private := filepath.Dir(r.Executable)
	dir := filepath.Join(private, "bin")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	installed := filepath.Join(dir, "pocketctl")
	if err := os.Rename(r.Executable, installed); err != nil {
		t.Fatal(err)
	}
	r.Executable = installed
	t.Cleanup(func() { _, _ = run("/bin/chmod", "-N", dir) })
	for _, rule := range []string{"everyone deny delete", "everyone allow list,search,readattr"} {
		if _, err := run("/bin/chmod", "+a", rule, dir); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := eligible(installed); err != nil {
		t.Fatal("rejected read-only or deny-delete directory ACL:", err)
	}
	if _, err := run("/bin/chmod", "+a", "everyone allow add_file", dir); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, false); err == nil {
		t.Fatal("installed through a newly writable directory ACL")
	}
	if _, err := run("/bin/chmod", "-N", dir); err != nil {
		t.Fatal(err)
	}
	// The original binary predates this read-only inheritable ACL. A new
	// binary would inherit it and fail the daemon's own capability checks.
	if _, err := run("/bin/chmod", "+a", "everyone allow readattr,file_inherit", dir); err != nil {
		t.Fatal(err)
	}
	if _, err := eligible(installed); err != nil {
		t.Fatal("the original binary should remain eligible", err)
	}
	if err := r.swap(base, false); err == nil {
		t.Fatal("published a staged executable with an inherited ACL")
	}
	if _, err := run("/bin/chmod", "-N", dir); err != nil {
		t.Fatal(err)
	}
	if err := unix.Setxattr(installed, "com.apple.quarantine", []byte("0081;00000000;PocketCtlTest;"), 0); err != nil {
		t.Fatal(err)
	}
	if err := r.swap(base, false); err == nil {
		t.Fatal("replaced executable with a newly applied quarantine")
	}
	if sha, err := digest(installed); err != nil || sha != r.OldSHA {
		t.Fatal("original image changed", sha, err)
	}
}
