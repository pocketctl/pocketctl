package ws

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSpoolAppendPreservesFrameBytes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "outbound.log")
	s, err := openSpool(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var want bytes.Buffer
	for i, size := range []int{64, 1023, 1024, 1025, 64 << 10, 300} {
		seq := int64(i + 1)
		frame := ev(seq, strings.Repeat("x", size-len(ev(seq, "").data)))
		// The outbound buffer owns the entire backing store, including any spare byte.
		data := append(bytes.Clone(frame.data), '!')
		s.append(data[:size])
		if !bytes.Equal(data[:size], frame.data) || data[size] != '!' {
			t.Fatal("append modified the caller's storage")
		}
		want.Write(frame.data)
		want.WriteByte('\n')
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, want.Bytes()) {
			t.Fatalf("record %d missing or malformed immediately after append: %v", i, err)
		}
	}
}

func TestSpoolAppendAfterShortWrite(t *testing.T) {
	for _, n := range []int{7, len(ev(2, "interrupted").data)} {
		path := filepath.Join(t.TempDir(), "outbound.log")
		s, err := openSpool(path)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		first, partial, tail := ev(1, "first"), ev(2, "interrupted"), ev(3, "tail")
		s.append(first.data)
		// Simulate a full filesystem that accepted only a prefix, then
		// recovered before the next append on the same open handle.
		if _, err := s.f.Write(partial.data[:n]); err != nil {
			t.Fatal(err)
		}
		s.needsRewrite = true
		s.append(tail.data)
		want := []bufferedEvent{first}
		if n == len(partial.data) {
			want = append(want, partial)
		}
		checkSpoolTail(t, path, append(want, tail))
		s.trim(len(first.data)+1, len(partial.data)+len(tail.data)+2, []bufferedEvent{partial, tail})
		checkSpoolTail(t, path, []bufferedEvent{partial, tail})
	}
}

func BenchmarkSpoolAppend(b *testing.B) {
	for _, size := range []int{256, 768, 1023, 1024, 4096} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			s, err := openSpool(filepath.Join(b.TempDir(), "outbound.log"))
			if err != nil {
				b.Fatal(err)
			}
			defer s.Close()
			frame := ev(1, strings.Repeat("x", size-len(ev(1, "").data)))
			b.ReportAllocs()
			b.SetBytes(int64(size))
			// Keep the temporary log bounded even with a long -benchtime.
			pending := 0
			for b.Loop() {
				if pending == 4096 {
					s.trim(0, 0, nil)
					pending = 0
				}
				s.append(frame.data)
				if s.needsRewrite {
					b.Fatal("write failed")
				}
				pending++
			}
		})
	}
}
