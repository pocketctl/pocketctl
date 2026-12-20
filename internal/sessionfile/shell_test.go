package sessionfile

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestLiteralShellDocument(t *testing.T) {
	script := "cat > README.md <<'__QUOTA__'\n# 设计\n\n$HOME\n__QUOTA__"
	zero, one := 0, 1
	check := func(cmd any, cwd string, exit *int, want bool) {
		t.Helper()
		raw, _ := json.Marshal(cmd)
		got, ok := ShellDocument(Evidence{Call: "cmd"}, raw, cwd, exit)
		if ok != want || ok && (got.Expected != SHA([]byte("# 设计\n\n$HOME\n")) || got.Path != "/work/docs/README.md" || got.Call != "cmd") {
			t.Errorf("proof=%+v accepted=%v for %#v", got, ok, cmd)
		}
	}
	const root = "/work/docs"
	check(script, root, &zero, true)
	check([]string{"/bin/zsh", "-lc", script}, "file:///work/docs", &zero, true)
	check("/bin/bash -lc '"+strings.ReplaceAll(script, "'", "'\\''")+"'", root, &zero, true)
	for _, cmd := range []string{"echo ok > README.md", "node pack.cjs", "cat README.md", script + "\ntrue", script + "\nrm x\n__QUOTA__", strings.ReplaceAll(script, "'", ""), strings.Replace(script, "README", "../README", 1), strings.Replace(script, "README", "$NAME", 1), "false; " + script} {
		check(cmd, root, &zero, false)
	}
	check(script, "file://example.com/work/docs", &zero, false)
	check(script, "", &zero, false)
	check(script, root, &one, false)
	check(script, root, nil, false)
	check([]string{"printf", "-lc", script}, root, &zero, false)
}
func TestMarkdownDropsLocalImageWithoutLoadingIt(t *testing.T) {
	src := "# 评审\n\n![设计稿](overview.png)\n![](./assets/photo.jpg)\n\n[link](index.html)\n\n~~~\n![sample](keep.png)\n~~~"
	body, reason := staticDocument([]byte(src), "markdown")
	if reason != "" || string(body) != "# 评审\n\n〔设计稿〕\n〔…〕\n\n[link](index.html)\n\n~~~\n![sample](keep.png)\n~~~" {
		t.Fatalf("%q %s", body, reason)
	}
	for _, bad := range []string{"https://evil.test/x.png", "//external/a.png", "/tmp/a.png", "../key.png", "data:image/png;base64,0", "javascript:a.png", "unsafe.svg", "x.png?token=123456789", ".ssh/a.png"} {
		if _, reason := staticDocument([]byte("![secret]("+bad+")"), "markdown"); reason == "" {
			t.Errorf("allowed %s", bad)
		}
	}
}
