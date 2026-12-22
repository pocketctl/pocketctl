package ptyscan

import (
	"bytes"
	"strings"
	"testing"
)

func TestMenuAcrossCursorByteBoundaries(t *testing.T) {
	for _, cursor := range []string{"❯", "›", "\xe2\r\x9d\xaf"} {
		menu := []byte("是否继续\n" + cursor + " 1. 允许\n  2. 拒绝\n")
		for cut := 0; cut <= len(menu); cut++ {
			s := NewScanner("s")
			count := len(s.Feed(menu[:cut])) + len(s.Feed(menu[cut:]))
			prompt := s.ActivePrompt()
			if count != 1 || prompt == nil || len(prompt.Options) != 2 || prompt.Options[1].Label != "拒绝" {
				t.Fatalf("cursor %q split %d: %d events, prompt=%+v", cursor, cut, count, prompt)
			}
		}
	}
}

func TestMenuAfterFullWindowWithoutCursor(t *testing.T) {
	s := NewScanner("s")
	if events := s.Feed(bytes.Repeat([]byte("x"), maxBufBytes)); len(events) != 0 {
		t.Fatal("unexpected menu")
	}
	if events := s.Feed([]byte("\nDo you want to proceed?\n")); len(events) != 0 {
		t.Fatal("premature menu")
	}
	if events := s.Feed([]byte("❯ 1. Yes\n  2. No\n")); len(events) != 1 {
		t.Fatal("lost question from preceding read")
	}
	active := s.ActiveRequestID()
	if events := s.Feed(bytes.Repeat([]byte("x"), maxBufBytes)); len(events) != 0 || s.ActiveRequestID() != active {
		t.Fatal("unrelated output cleared the pending prompt")
	}
	if keys, err := s.ClaimChoice(active, "2"); err != nil || keys != "2\r" {
		t.Fatalf("choice %q: %v", keys, err)
	}
}

func BenchmarkMenuScan(b *testing.B) {
	for _, tc := range []struct{ name, chunk string }{
		{"plain", "running task " + strings.Repeat("x", 114) + "\n"},
		{"ansi", "\r\x1b[2K\x1b[36m⠙ Processing …… 英文测试 \x1b[0m"},
		{"cursor", "\r\x1b[2K\x1b[36m❯ Processing …… 英文测试 \x1b[0m"},
		{"menu", "\x1b[1;1HDo you want to proceed?\x1b[2;1H❯ 1. Yes\x1b[3;1H  2. No"},
	} {
		b.Run(tc.name, func(b *testing.B) {
			s := NewScanner("s")
			chunk := []byte(tc.chunk + strings.Repeat(" ", 128-len(tc.chunk)))
			for range 4 {
				s.Feed(bytes.Repeat(chunk, 32))
			}
			b.ReportAllocs()
			for b.Loop() {
				s.Feed(chunk)
			}
		})
	}
}
