package session

import (
	"fmt"
	"testing"
)

func TestRecoveredNativeTotal(t *testing.T) {
	t.Setenv("POCKETCTL_PILOT_RUNTIME", "fixture")
	const sample = `"inputTokens":80,"outputTokens":20,"cachedInputTokens":10,"totalTokens":100`
	for _, tt := range []struct {
		tail string
		ok   bool
	}{
		{sample, false}, {sample + `,"reasoningOutputTokens":1`, false}, {sample + `,"reasoningOutputTokens":0`, true},
	} {
		raw := fmt.Sprintf(`{"threadId":"thread","turnId":"turn","tokenUsage":{"last":{%s,"reasoningOutputTokens":0},"total":{%s}}}`, sample, tt.tail)
		events := newCodexProjection(2).projectUsage([]byte(raw))
		if len(events) != 1 || (events[0].CodexUsageTotal != nil) != tt.ok {
			t.Fatal("incorrect cumulative witness")
		}
		if tt.ok && *events[0].CodexUsageTotal != *events[0].Usage {
			t.Fatal("counter mismatch")
		}
	}
}
