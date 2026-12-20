package sessionfile

import (
	"bytes"
	"encoding/json"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
)

// Accept only the entire, unambiguous literal form. A successful shell exit,
// output, mtime or a path mentioned by a model is never sufficient on its own.
// Quoting the delimiter disables substitutions in the body. The worker still
// verifies every byte and the session's workspace before publishing anything.
var literalCat = regexp.MustCompile("^cat[ \\t]+>[ \\t]*([a-zA-Z0-9_./\\p{L}\\p{N}-]+)[ \\t]+<<[ \\t]*'([a-zA-Z_][a-zA-Z_0-9]{0,63})'[ \\t]*$")

var shellExecutable = regexp.MustCompile("^(/bin/|/usr/bin/)?(bash|zsh|sh)$")
var shellWrapper = regexp.MustCompile("^(/bin/|/usr/bin/)?(bash|zsh|sh) -(l?c) '")

func ShellDocument(ev Evidence, command json.RawMessage, cwd string, exit *int) (Evidence, bool) {
	if exit == nil || *exit != 0 || len(command) > maxDocument*3 || !bytes.Contains(command, []byte("cat ")) {
		return Evidence{}, false
	}
	var script string
	if len(command) > 0 && command[0] == '[' {
		var argv []string
		if json.Unmarshal(command, &argv) != nil || len(argv) != 3 ||
			!shellExecutable.MatchString(argv[0]) || (argv[1] != "-lc" && argv[1] != "-c") {
			return Evidence{}, false
		}
		script = argv[2]
	} else if json.Unmarshal(command, &script) != nil {
		return Evidence{}, false
	} else if prefix := shellWrapper.FindString(script); prefix != "" {
		// app-server may shell-quote the argv for display. Only undo the two
		// conventional single quote encodings, never expand shell syntax.
		if !strings.HasSuffix(script, "'") || len(script) <= len(prefix) {
			return Evidence{}, false
		}
		script = script[len(prefix) : len(script)-1]
		if strings.ContainsAny(script, "\x00\r") {
			return Evidence{}, false
		}
		script = strings.NewReplacer("'\\''", "\x00", "'\"'\"'", "\x00").Replace(script)
		if strings.Contains(script, "'") {
			return Evidence{}, false
		}
		script = strings.ReplaceAll(script, "\x00", "'")
	}
	header, tail, ok := strings.Cut(script, "\n")
	if !ok || len(header) > 4200 || strings.ContainsAny(script, "\r\x00") {
		return Evidence{}, false
	}
	parts := literalCat.FindStringSubmatch(header)
	if parts == nil || !safePath(parts[1]) || (fileFormat(parts[1]) != "markdown" && fileFormat(parts[1]) != "html") {
		return Evidence{}, false
	}
	tail = strings.TrimSuffix(tail, "\n")
	body, ok := strings.CutSuffix(tail, parts[2])
	if !ok || !strings.HasSuffix(body, "\n") || len(body) > maxDocument ||
		strings.Contains("\n"+body, "\n"+parts[2]+"\n") {
		return Evidence{}, false
	}
	if strings.HasPrefix(cwd, "file:") {
		u, err := url.Parse(cwd)
		if err != nil || u.Host != "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return Evidence{}, false
		}
		cwd = u.Path
	}
	ev.Path = parts[1]
	if !filepath.IsAbs(ev.Path) {
		if !filepath.IsAbs(cwd) || !safePath(cwd) {
			return Evidence{}, false
		}
		ev.Path = filepath.Join(cwd, ev.Path)
	}
	ev.Expected = SHA([]byte(body))
	return ev, true
}
