package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCodexFileUploadSwitches(t *testing.T) {
	const docs = "POCKETCTL_CODEX_FILE_UPLOAD"
	const imgs = "POCKETCTL_CODEX_IMAGE_UPLOAD"
	t.Setenv("POCKETCTL_SESSION_DOCUMENT_CAPTURE", "on")
	old := daemonSwitchDefaults
	t.Cleanup(func() { daemonSwitchDefaults = old })
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("SHELL", "/bin/zsh")
	t.Setenv("ZDOTDIR", home)
	for _, name := range []string{docs, imgs} {
		t.Setenv(name, "")
		_ = os.Unsetenv(name)
	}
	if err := LoadDaemonSwitches(); err != nil {
		t.Fatal(err)
	}
	if d, i, _ := CodexFileUploads(); d || i {
		t.Fatal("legacy switch granted upload")
	}
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("export "+docs+"=off\nexport "+imgs+"=off\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(home, ".pocketctl"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".pocketctl", "daemon.env"), []byte(docs+"=on\n"+imgs+"=on\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := LoadDaemonSwitches(); err != nil {
		t.Fatal(err)
	}
	if d, i, _ := CodexFileUploads(); !d || !i {
		t.Fatal("daemon file lost precedence")
	}
	for _, tt := range []struct {
		doc, img          string
		documents, images bool
		invalid           int
	}{
		{"", "on", false, false, 0}, {"off", "on", false, false, 0}, {"on", "", true, false, 0},
		{"on", "on", true, true, 0}, {"on", "secret", true, false, 1}, {"1", "true", false, false, 2},
	} {
		t.Setenv(docs, tt.doc)
		t.Setenv(imgs, tt.img)
		d, i, bad := CodexFileUploads()
		if d != tt.documents || i != tt.images || len(bad) != tt.invalid {
			t.Errorf("%+v got %v,%v,%v", tt, d, i, bad)
		}
		for _, key := range bad {
			if key != docs && key != imgs {
				t.Fatal("exposed a configuration value")
			}
		}
	}
}
