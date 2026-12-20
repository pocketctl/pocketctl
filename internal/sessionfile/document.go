package sessionfile

import (
	"bytes"
	"html"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
	nethtml "golang.org/x/net/html"
)

func staticDocument(src []byte, format string) ([]byte, string) {
	if len(src) == 0 || len(src) > maxDocument {
		return nil, "too_large"
	}
	if !utf8.Valid(src) {
		return nil, "unsupported"
	}
	for _, b := range src {
		if b < 32 && b != '\t' && b != '\n' && b != '\r' || b == 127 {
			return nil, "unsupported"
		}
	}
	contentType := http.DetectContentType(bytes.TrimPrefix(src, []byte("\xef\xbb\xbf")))
	if !strings.HasPrefix(contentType, "text/plain") && !strings.HasPrefix(contentType, "text/html") {
		return nil, "unsupported"
	}
	if Risky(string(src)) {
		return nil, "unsafe"
	}
	if format == "markdown" {
		return markdown(src)
	}
	return staticHTML(src)
}

// Never load external resources. Reject raw HTML and remaining image embeds. Check
// rendered text too so formatting cannot split a token.
func markdown(src []byte) ([]byte, string) {
	p := goldmark.New().Parser()
	var alt altText
	if bytes.Contains(src, []byte("![")) {
		alt.Extend(p)
	}
	tree := p.Parse(text.NewReader(src))
	if alt.last > 0 {
		alt.out.Write(src[alt.last:])
		src = alt.out.Bytes()
		if len(src) > maxDocument || Risky(string(src)) {
			return nil, "unsafe"
		}
		tree = goldmark.New().Parser().Parse(text.NewReader(src))
	}
	var visible bytes.Buffer
	invalid := false
	_ = ast.Walk(tree, func(n ast.Node, enter bool) (ast.WalkStatus, error) {
		if !enter {
			return ast.WalkContinue, nil
		}
		switch v := n.(type) {
		case *ast.RawHTML, *ast.HTMLBlock:
			invalid = true
		case *ast.Link:
			if Risky(string(v.Destination)) || Risky(string(v.Title)) || badURI(v.Destination) {
				invalid = true
			}
		case *ast.Image:
			// Reject embedded resources, including data: URIs and local image paths.
			invalid = true
		case *ast.Text:
			visible.Write(v.Segment.Value(src))
			if v.SoftLineBreak() || v.HardLineBreak() {
				visible.WriteByte('\n')
			}
		case *ast.String:
			visible.Write(v.Value)
		}
		if invalid || visible.Len() > maxDocument {
			return ast.WalkStop, nil
		}
		return ast.WalkContinue, nil
	})
	if invalid || visible.Len() > maxDocument || Risky(visible.String()) {
		return nil, "unsafe"
	}
	return src, ""
}

func badURI(raw []byte) bool {
	dest := strings.ToLower(strings.TrimSpace(html.UnescapeString(string(raw))))
	return strings.Contains(dest, ":") && !strings.HasPrefix(dest, "https://") && !strings.HasPrefix(dest, "http://")
}

var safeTags = func() map[string]bool {
	tags := map[string]bool{}
	for _, tag := range strings.Fields("html body main article section header footer aside nav div span p h1 h2 h3 h4 h5 h6 blockquote pre code kbd samp var b i u s em strong small mark abbr time sub sup del ins ul ol li dl dt dd table caption thead tbody tfoot tr th td figure figcaption hr br") {
		tags[tag] = true
	}
	return tags
}()

// Stream a small static allowlist, re-escaping all text. Drop all attributes
// including URLs, styles, handlers and form actions. Never fetch resources.
func staticHTML(src []byte) ([]byte, string) {
	tokenizer := nethtml.NewTokenizer(bytes.NewReader(src))
	var out, visible bytes.Buffer
	var stack []string
	skip := ""
	found := false
	tokens := 0
	for {
		kind := tokenizer.Next()
		if kind == nethtml.ErrorToken {
			break
		}
		tokens++
		if tokens > 100000 || out.Len() > maxDocument || len(stack) > 256 {
			return nil, "too_large"
		}
		token := tokenizer.Token()
		tag := token.Data
		for _, a := range token.Attr {
			if Risky(a.Val) {
				return nil, "unsafe"
			}
		}
		if skip != "" {
			if kind == nethtml.EndTagToken && tag == skip {
				skip = ""
			}
			continue
		}
		switch kind {
		case nethtml.TextToken:
			visible.WriteString(tag)
			out.WriteString(html.EscapeString(tag))
		case nethtml.StartTagToken, nethtml.SelfClosingTagToken:
			switch tag {
			case "script", "style", "iframe", "object", "template", "noscript", "svg", "math", "textarea", "title":
				if kind == nethtml.StartTagToken {
					skip = tag
				}
				continue
			}
			if !safeTags[tag] {
				continue
			}
			found = true
			out.WriteString("<" + tag + ">")
			if tag != "br" && tag != "hr" {
				stack = append(stack, tag)
			}
		case nethtml.EndTagToken:
			if len(stack) > 0 && stack[len(stack)-1] == tag {
				stack = stack[:len(stack)-1]
				out.WriteString("</" + tag + ">")
			}
		}
	}
	if !found || strings.TrimSpace(visible.String()) == "" || skip != "" {
		return nil, "unsupported"
	}
	if Risky(visible.String()) {
		return nil, "unsafe"
	}
	for i := len(stack) - 1; i >= 0; i-- {
		out.WriteString("</" + stack[i] + ">")
	}
	if out.Len() > maxDocument {
		return nil, "too_large"
	}
	return out.Bytes(), ""
}
