package session

import (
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
	if len(item.Result) > 0 {
		_ = json.Unmarshal(item.Result, &result)
	}
	failed := item.Status == "failed" || item.Status == "error" || result.IsError || (len(item.Error) > 0 && string(item.Error) != "null")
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
