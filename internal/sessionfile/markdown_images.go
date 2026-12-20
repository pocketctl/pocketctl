package sessionfile

import (
	"bytes"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

// Intercept simple inline, relative raster images before the normal link
// parser. This preserves code samples. Never resolve, retain or open the
// destination. Anything ambiguous still goes through the deny-by-default
// checks in markdown(), including a full reparse of the rewritten copy.
var localImage = regexp.MustCompile("^!\\[([^\\[\\]<>\\\\\\r\\n]{0,999})\\]\\(([^()\\t\\r\\n <>?#%]+)\\)")

type altText struct {
	last int
	out  bytes.Buffer
}

func (*altText) Trigger() []byte { return []byte{'!'} }

func (a *altText) Parse(_ ast.Node, r text.Reader, _ parser.Context) ast.Node {
	line, segment := r.PeekLine()
	if len(line) > 8192 {
		line = line[:8192]
	}
	m := localImage.FindSubmatch(line)
	if m == nil || segment.Start < a.last {
		return nil
	}
	dest := string(m[2])
	if !safePath(dest) || !filepath.IsLocal(dest) || !isImage(fileFormat(dest)) {
		return nil
	}
	alt := strings.TrimSpace(string(m[1]))
	if alt == "" {
		alt = "…"
	}
	a.out.Write(r.Source()[a.last:segment.Start])
	a.out.WriteString("〔" + alt + "〕")
	a.last = segment.Start + len(m[0])
	r.Advance(len(m[0]))
	return ast.NewString([]byte(alt))
}

func (a *altText) Extend(p parser.Parser) {
	p.AddOptions(parser.WithInlineParsers(util.Prioritized(a, 50)))
}
