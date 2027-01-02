package session

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPilotKernelBoundary(t *testing.T) {
	base, _ := filepath.EvalSymlinks(t.TempDir())
	var roots []PilotRoot
	for _, role := range []string{"source", "execute", "review"} {
		cwd := filepath.Join(base, role)
		home := cwd + "-home"
		for _, p := range []string{home, cwd} {
			if err := os.Mkdir(p, 0700); err != nil {
				t.Fatal(err)
			}
		}
		roots = append(roots, PilotRoot{home, cwd, pilotWorkspace("host", cwd), role, false})
	}
	file := filepath.Join(base, "manifest")
	raw, _ := json.Marshal(PilotManifest{"1", "host", 19744, roots})
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("POCKETCTL_PILOT_RUNTIME", file)
	for _, r := range roots {
		for _, dest := range roots {
			path := filepath.Join(dest.Cwd, "write-"+r.Role)
			cmd := exec.Command("/usr/bin/touch", path)
			cmd.Env = []string{"CODEX_HOME=" + r.Home}
			socket := ""
			if r.Role == "source" {
				socket = filepath.Join(base, "s")
			}
			if _, err := pilotConstrain(cmd, socket); err != nil {
				t.Fatal(err)
			}
			out, err := cmd.CombinedOutput()
			_, statErr := os.Stat(path)
			want := dest == r && r.Role != "review"
			if (err == nil) != want || (statErr == nil) != want {
				t.Fatalf("%s -> %s %v %s", r.Role, dest.Role, err, out)
			}
		}
	}
	t.Setenv("POCKETCTL_PILOT_SOURCE_FILES", "allowed")
	for _, name := range []string{"allowed", "forbidden"} {
		cmd := exec.Command("/usr/bin/touch", filepath.Join(roots[0].Cwd, name))
		cmd.Env = []string{"CODEX_HOME=" + roots[0].Home}
		if _, err := pilotConstrain(cmd, filepath.Join(base, "s")); err != nil {
			t.Fatal(err)
		}
		if err := cmd.Run(); (err == nil) != (name == "allowed") {
			t.Fatalf("restricted source %s: %v", name, err)
		}
	}
	t.Setenv("POCKETCTL_PILOT_SOURCE_FILES", "../other")
	cmd := exec.Command("/usr/bin/true")
	cmd.Env = []string{"CODEX_HOME=" + roots[0].Home}
	if _, err := pilotConstrain(cmd, filepath.Join(base, "s")); err == nil {
		t.Fatal("escape")
	}
	if err := os.Rename(roots[1].Cwd, roots[1].Cwd+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(roots[1].Cwd, 0700); err != nil {
		t.Fatal(err)
	}
	if roots[1].Current() {
		t.Fatal("replaced directory")
	}
}
