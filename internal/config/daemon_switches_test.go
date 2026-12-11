package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"mvdan.cc/sh/v3/syntax"
)

func TestDaemonSwitchFilePrecedenceAndReload(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("SHELL", "/bin/zsh")
	t.Setenv("ZDOTDIR", home)
	const key = "POCKETCTL_SESSION_DOCUMENT_CAPTURE"
	t.Setenv(key, "")
	if err := os.Unsetenv(key); err != nil {
		t.Fatal(err)
	}
	prev := daemonSwitchDefaults
	t.Cleanup(func() { daemonSwitchDefaults = prev })
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("export "+key+"=on\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := LoadDaemonSwitches(); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && DaemonSwitch(key) != "on" {
		t.Fatal("missing shell export")
	}
	if err := os.Mkdir(filepath.Join(home, ".pocketctl"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".pocketctl", "daemon.env")
	for _, val := range []string{"off", "on"} {
		if err := os.WriteFile(path, []byte(key+"="+val+" # mode\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := LoadDaemonSwitches(); err != nil {
			t.Fatal(err)
		}
		if got := DaemonSwitch(key); got != val {
			t.Fatalf("after reload: got %q, want %q", got, val)
		}
	}
	if _, ok := os.LookupEnv(key); ok {
		t.Fatal("file settings leaked into child environment")
	}
	t.Setenv(key, "off")
	if DaemonSwitch(key) != "off" {
		t.Fatal("process override ignored")
	}
	t.Setenv(key, "")
	if DaemonSwitch(key) != "" {
		t.Fatal("explicit empty process override ignored")
	}
}

func TestDaemonSwitchesReadOnlyTopLevelLiteralExports(t *testing.T) {
	const source = `export POCKETCTL_SPOOL='0'
export POCKETCTL_CODEX_ADMISSION="off"
export POCKETCTL_CODEX_EDITED_FILES=off
unset POCKETCTL_CODEX_EDITED_FILES
if false; then
  export POCKETCTL_TEAM_STEPS_V1=on
fi
fn() {
  export POCKETCTL_SESSION_DOCUMENT_CAPTURE=on
}
cat <<'HERE'
export POCKETCTL_TRUSTED_ACTION_POLICY_V1=on
HERE
export POCKETCTL_CLAUDE_JSONL_V2=$(touch should-never-run)
POCKETCTL_TURN_ENRICHMENT=enforce
export POCKETCTL_TOKEN=private
export POCKETCTL_DAEMON_CHILD=1
`
	for _, dialect := range []syntax.LangVariant{syntax.LangBash, syntax.LangZsh} {
		path := filepath.Join(t.TempDir(), "rc")
		if err := os.WriteFile(path, []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		if err := readDaemonSwitches(path, dialect, false, got); err != nil {
			t.Fatal(err)
		}
		if len(got) != 2 || got["POCKETCTL_SPOOL"] != "0" || got["POCKETCTL_CODEX_ADMISSION"] != "off" {
			t.Fatalf("unexpected switches under %v: %v", dialect, got)
		}
	}
}

func TestInvalidDaemonSwitchFileIsAtomicAndRedacted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "daemon.env")
	if err := os.WriteFile(path, []byte("POCKETCTL_SPOOL=0\nfor secret-in-diagnostic !"), 0600); err != nil {
		t.Fatal(err)
	}
	values := map[string]string{"POCKETCTL_SPOOL": "1"}
	err := readDaemonSwitches(path, syntax.LangBash, true, values)
	if err == nil || strings.Contains(err.Error(), "secret-in-diagnostic") || values["POCKETCTL_SPOOL"] != "1" {
		t.Fatal("invalid file was applied or logged")
	}
}
