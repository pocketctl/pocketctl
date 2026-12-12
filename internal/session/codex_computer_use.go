package session

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

// Only a direct, successful operation is positive evidence for a surface.
// Inventory calls, compound scripts and arbitrary page text are inconclusive.
var desktopProbe = regexp.MustCompile(`^\s*(?:(?:let|const|var)\s+\w+\s*=\s*)?await\s+cua\.getApp\(\s*["'](?:Google Chrome|com\.google\.Chrome)["']\s*\)\s*;?\s*$`)
var chromeProbe = regexp.MustCompile(`^\s*(?:(?:let|const|var)\s+\w+\s*=\s*)?await\s+cua\.getBrowser\(\s*\{\s*id\s*:\s*["']chrome["']\s*\}\s*\)\s*;?\s*$`)

// Never send error text, script contents or host connection information in
// diagnostics. An MCP error can be nested in a completed turn or item.
func computerUseObservation(item codexThreadItem) (string, bool) {
	var result struct {
		IsError bool
		Content []struct{ Text string }
	}
	var failure struct{ Message string }
	if len(item.Error) > 0 {
		_ = json.Unmarshal(item.Error, &failure)
	}
	if failure.Message == "" && len(item.Result) > 0 {
		_ = json.Unmarshal(computerUseMetadata(item.Result), &result)
	}
	failed := item.Status == "failed" || item.Status == "error" || result.IsError || item.hasError()
	if failed {
		msg := failure.Message
		if msg == "" && len(result.Content) > 0 {
			msg = result.Content[0].Text
		}
		msg = strings.ToLower(strings.TrimSpace(msg))
		switch {
		case strings.Contains(msg, "not approved"), strings.Contains(msg, "permission denied"), strings.Contains(msg, "user denied"), strings.Contains(msg, "user declined"):
			return "denied", true
		case strings.Contains(msg, "disabled"), strings.Contains(msg, "not allowed"), strings.Contains(msg, "blocked by policy"):
			return "blocked", true
		case strings.Contains(msg, "sky computer use native pipe startup failed"):
			return "desktop_pipe_failed", true
		case strings.Contains(msg, "the browser access host is unavailable"):
			return "browser_host_unavailable", true
		case strings.Contains(msg, "mcp server not ready"), strings.Contains(msg, "mcp server failed to start"), strings.Contains(msg, "unknown mcp server"):
			return "plugin_unavailable", true
		default:
			return "tool_failed", true
		}
	}
	if item.Status != "completed" {
		return "unknown", false
	}
	var args struct{ Code string }
	if json.Unmarshal(item.Arguments, &args) == nil {
		switch {
		case desktopProbe.MatchString(args.Code):
			return "desktop_ok", false
		case chromeProbe.MatchString(args.Code):
			return "chrome_ok", false
		}
	}
	return "tool_ok", false
}

// computerUseMetadata is only used on a validated json.RawMessage for the
// diagnostic decode. Omit large, unescaped "data" strings from this temporary
// view. The original result remains authoritative for output and hashing.
// Other layouts, escaped strings and error text go through encoding/json
// unchanged, including fields that follow the image.
func computerUseMetadata(result json.RawMessage) json.RawMessage {
	const threshold = 32 << 10
	const field = `"data":"`
	var small []byte
	keep := 0
	for pos := 0; len(result)-pos >= threshold; {
		at := bytes.Index(result[pos:], []byte(field))
		if at < 0 {
			break
		}
		key := pos + at
		pos = key + len(field)
		if key == 0 || (result[key-1] != '{' && result[key-1] != ',') {
			continue
		}
		n := bytes.IndexByte(result[pos:], '"')
		if n < 0 {
			break
		}
		if n >= threshold && bytes.IndexByte(result[pos:pos+n], '\\') < 0 {
			small = append(small, result[keep:pos]...)
			keep = pos + n
		}
		pos += n + 1
	}
	if keep == 0 {
		return result
	}
	return append(small, result[keep:]...)
}
