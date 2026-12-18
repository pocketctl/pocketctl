package sessionfile

import (
	"encoding/json"
	"html"
	"net/url"
	"regexp"
	"strings"

	"github.com/pocketctl/pocketctl/internal/memorysync"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// High-confidence patterns only. These rules supplement the shared Memory
// detector. No matched text or rule arguments are logged or returned.
var sensitive = regexp.MustCompile(`(?i)(?:-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|\b(?:AKIA|ASIA|LTAI|AKID|A3T[A-Z0-9])[A-Z0-9]{16,}|\b(?:github_pat_|glpat-|npm_|hf_|sk_(?:live|test)_)[A-Za-z0-9_\-]{16,}|\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_.=\-]{8,}|(?:postgres(?:ql)?|mysql|redis[s]?|mongodb(?:\+srv)?|amqp[s]?|mariadb|mssql)://[^\s/:@]+:[^\s@]+@|(?:[?&]|&amp;)(?:x-(?:amz|oss|goog)-signature|signature|sig|token|access_token|security-token|x-amz-credential|x-oss-credential|ossaccesskeyid)=\S+|(?:\b|_)(?:password|passwd|pwd|secret|(?:[a-z0-9_-]+)?(?:token|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|password))["']?\s*(?::|=)\s*["']?[^"'\s<>]{4,}|\b[1-9]\d{5}(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])\d{3}[0-9X]\b|\b\d{3}-\d{2}-\d{4}\b|(?:手机|电话|mobile|phone)\s*[:：=]?\s*(?:\+?86[ -]?)?1[3-9]\d{9}\b)`)

// Keep the large patterns off ordinary message deltas and full text
// snapshots. Every rule has a corresponding literal or digit sequence here.
func possibleRisk(value string) bool {
	if len(value) < 7 {
		return false
	}
	lower := strings.ToLower(value)
	for _, marker := range []string{"-----begin ", "akia", "asia", "ltai", "akid", "a3t", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "xox", "aiza", "sk-", "github_pat_", "glpat-", "npm_", "hf_", "sk_live_", "sk_test_", "eyj", "bearer", "basic", "://", "signature", "sig=", "credential", "ossaccesskeyid", "token", "key", "password", "passwd", "pwd", "secret", "手机", "电话", "mobile", "phone"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	digits := 0
	for i := 0; i < len(value); i++ {
		if value[i] >= '0' && value[i] <= '9' {
			digits++
			if digits == 17 {
				return true
			}
		} else {
			if digits >= 3 && value[i] == '-' {
				return true
			}
			digits = 0
		}
	}
	return false
}

func Risky(value string) bool {
	if value == "" {
		return false
	}
	for n := 0; n < 3; n++ {
		if possibleRisk(value) && (memorysync.ContainsSecret(value) || sensitive.MatchString(value)) {
			return true
		}
		decoded := value
		if strings.Contains(decoded, "&") {
			decoded = html.UnescapeString(decoded)
		}
		if strings.Contains(decoded, "%") {
			if s, err := url.PathUnescape(decoded); err == nil {
				decoded = s
			}
		}
		if decoded == value {
			break
		}
		value = decoded
	}
	return false
}

// RedactCodexEvent runs before ordinary events reach the durable queue.
// Preserve identity and lifecycle fields. A blocked diff must not survive
// through the tool echo, full snapshot, metadata, or a title request.
func RedactCodexEvent(e *protocol.DaemonEvent) {
	oldText, oldOutput := e.Text, e.Output
	if e.Snapshot != "" && Risky(e.Snapshot) {
		e.Snapshot, e.Text = "[redacted]", "[redacted]"
	} else if e.Text != e.Snapshot && Risky(e.Text) {
		e.Text = "[redacted]"
	}
	for _, field := range []*string{&e.Diff, &e.Output, &e.Error, &e.Prompt, &e.Description, &e.Title, &e.UserMessage, &e.AssistantMessage, &e.Message, &e.Command, &e.Explanation} {
		if Risky(*field) {
			*field = "[redacted]"
		}
	}
	if e.StreamID != "" && e.Final && (oldText != e.Text || oldOutput != e.Output) {
		payload := e.Text
		if e.Type == "tool_result" {
			payload = e.Output
		}
		e.TotalBytes = len(payload)
		e.ContentHash = SHA([]byte(payload))[:16]
	}
	for _, raw := range []*json.RawMessage{&e.Input, &e.Metadata, &e.PartSource} {
		if len(*raw) > 0 && riskyJSON(*raw) {
			*raw = json.RawMessage(`{"redacted":true}`)
		}
	}
}

func riskyJSON(data []byte) bool {
	if Risky(string(data)) {
		return true
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	for {
		tok, err := dec.Token()
		if err != nil {
			return false
		}
		if value, ok := tok.(string); ok && Risky(value) {
			return true
		}
	}
}
