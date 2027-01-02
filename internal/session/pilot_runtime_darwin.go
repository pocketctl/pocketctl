package session

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

func pilotWorkspace(host, cwd string) string {
	st, err := os.Stat(cwd)
	if err != nil {
		return ""
	}
	raw := st.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%s:%d:%d", host, uint64(raw.Dev), raw.Ino)
}

// The app-server and every child inherit the kernel profile. A per-home
// private stdio process is mandatory for receivers. Never reuse a terminal
// socket or export the daemon token, control directory or ambient credentials.
func pilotConstrain(cmd *exec.Cmd, socket string) (*PilotRoot, error) {
	if !PilotEnabled() {
		return nil, nil
	}
	m, err := ReadPilotManifest()
	if err != nil {
		return nil, err
	}
	home := ""
	for _, s := range cmd.Env {
		if strings.HasPrefix(s, "CODEX_HOME=") {
			home = strings.TrimPrefix(s, "CODEX_HOME=")
		}
	}
	for _, r := range m.Roots {
		if r.Home != home {
			continue
		}
		if (r.Role == "source") != (socket != "") {
			return nil, ErrPilotDenied
		}
		q := strconv.Quote
		profile := "(version 1)(deny default)(import \"system.sb\")(allow process-exec process-fork sysctl-read mach-lookup ipc-posix-shm)(allow signal (target self))"
		// Do not consult the user's system proxy or forward loopback traffic to it.
		profile += `(deny mach-lookup (global-name "com.apple.SystemConfiguration.configd")(global-name "com.apple.SystemConfiguration.SCPreferences"))`
		profile += "(allow file-read-metadata)(allow file-read* (subpath \"/System\")(subpath \"/Library\")(subpath \"/usr\")(subpath \"/bin\")(subpath \"/dev\")(subpath \"/private/etc\")(subpath \"/opt/homebrew\")(literal " + q(cmd.Path) + ")(subpath " + q(r.Cwd) + "))"
		profile += "(allow file-read* file-write* (subpath " + q(home) + ")(literal \"/dev/null\"))(deny file-write* (literal " + q(home+"/config.toml") + "))"
		if socket != "" {
			// Codex can place the control socket and lock in the user-specific
			// short path. Provision only the exact local pair for this pilot home.
			if suffix := os.Getenv("POCKETCTL_PILOT_CONTROL_ID"); suffix != "" {
				if !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(suffix) {
					return nil, ErrPilotDenied
				}
				control := fmt.Sprintf("/private/tmp/codex-daemon-%d/%s", os.Getuid(), suffix)
				profile += "(allow file-read* file-write* (literal " + q(control) + ")(literal " + q(control+".lock") + "))(allow network-outbound (remote unix-socket (path " + q(control) + ")))"
			}
			profile += "(allow network-bind network-inbound (local unix-socket))(allow file-write* (literal " + q(socket) + "))"
		}
		if files, restricted := os.LookupEnv("POCKETCTL_PILOT_SOURCE_FILES"); restricted && r.Role == "source" {
			// Optional local restriction. Never apply a relative file outside the
			// registered source or grant a subtree through a symlink.
			for _, name := range strings.Split(files, ":") {
				path := filepath.Join(r.Cwd, name)
				parent := filepath.Dir(path)
				real, err := filepath.EvalSymlinks(parent)
				if !filepath.IsLocal(name) || filepath.Clean(name) != name || err != nil || real != parent || strings.ContainsAny(name, "\r\n") {
					return nil, ErrPilotDenied
				}
				if st, err := os.Lstat(path); !os.IsNotExist(err) && (err != nil || !st.Mode().IsRegular() || st.Sys().(*syscall.Stat_t).Nlink != 1) {
					return nil, ErrPilotDenied
				}
				profile += "(allow file-write* (literal " + q(path) + "))"
			}
		} else if r.Role != "review" {
			profile += "(allow file-write* (subpath " + q(r.Cwd) + "))"
		}
		profile += fmt.Sprintf("(allow network-outbound (remote tcp \"localhost:%d\"))", m.ModelPort)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=en_US.UTF-8", "NO_PROXY=*", "no_proxy=*", "CODEX_HOME=" + home, "HOME=" + home, "TMPDIR=" + home}
		if socket != "" {
			cmd.Env = append(cmd.Env, "POCKETCTL_CODEX_SOCKET="+socket)
		}
		cmd.Dir = home
		cmd.Args = append([]string{"/usr/bin/sandbox-exec", "-p", profile, cmd.Path}, cmd.Args[1:]...)
		cmd.Path = cmd.Args[0]
		return &r, nil
	}
	return nil, ErrPilotDenied
}
