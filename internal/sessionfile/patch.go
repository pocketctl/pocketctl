package sessionfile

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"regexp"
	"strconv"
	"strings"
)

// Native unified diffs establish the offsets and contents of every post-image
// hunk. Keep only offsets and hashes on the queue, never patch text.
type PostImage struct {
	start, count int
	digest       [32]byte
}

var hunkHeader = regexp.MustCompile("^@@ -[0-9]+(?:,[0-9]+)? \\+([0-9]{1,7})(?:,([0-9]{1,7}))? @@")

func NativePostImage(diff string) []PostImage {
	if len(diff) > maxDocument {
		return nil
	}
	scanner := bufio.NewScanner(strings.NewReader(diff))
	scanner.Buffer(make([]byte, 4096), maxDocument)
	var parts []PostImage
	var part PostImage
	h := sha256.New()
	left := 0
	seal := func() bool {
		if part.start == 0 {
			return true
		}
		if left != 0 || part.count == 0 || len(parts) >= 128 {
			return false
		}
		h.Sum(part.digest[:0])
		parts = append(parts, part)
		return true
	}
	edited := false
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "@@") {
			if !seal() {
				return nil
			}
			header := hunkHeader.FindStringSubmatch(line)
			if header == nil {
				return nil
			}
			start, _ := strconv.Atoi(header[1])
			if start < 1 {
				return nil
			}
			count := 1
			if header[2] != "" {
				count, _ = strconv.Atoi(header[2])
			}
			part = PostImage{start: start, count: count}
			left = count
			h.Reset()
			continue
		}
		if part.start == 0 || strings.HasPrefix(line, "\\ No newline") {
			continue
		}
		if len(line) == 0 {
			return nil
		}
		if line[0] == '-' {
			edited = true
			continue
		}
		if line[0] != '+' && line[0] != ' ' || left <= 0 {
			return nil
		}
		if line[0] == '+' {
			edited = true
		}
		_, _ = h.Write([]byte(line[1:]))
		_, _ = h.Write([]byte{'\n'})
		left--
	}
	if scanner.Err() != nil || !edited || !seal() {
		return nil
	}
	return parts
}
func verifyPatch(data []byte, patch []PostImage) bool {
	if len(patch) == 0 {
		return false
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 4096), maxDocument+1)
	line := 0
	h := sha256.New()
	for _, part := range patch {
		if part.start <= line {
			return false
		}
		for line < part.start-1 {
			if !scanner.Scan() {
				return false
			}
			line++
		}
		h.Reset()
		for j := 0; j < part.count; j++ {
			if !scanner.Scan() {
				return false
			}
			_, _ = h.Write(scanner.Bytes())
			_, _ = h.Write([]byte{'\n'})
			line++
		}
		if !bytes.Equal(part.digest[:], h.Sum(nil)) {
			return false
		}
	}
	return scanner.Err() == nil
}
