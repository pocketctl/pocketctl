package session

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// npm performs registry authentication, proxy, CA and offline policy handling.
// Metadata, an independent SHA-512 check and package identity must all agree
// before any downloaded executable is launched.
func (p *CodexRuntimeProvider) fetchNpmRelease(ctx context.Context, version, schema, expected string) (terminalRelease, func(), error) {
	var empty terminalRelease
	if !exactCodexVersion.MatchString(version) {
		return empty, nil, errors.New("invalid exact npm version")
	}
	platform, triple := codexNpmPlatform(runtime.GOOS, runtime.GOARCH)
	if platform == "" {
		return empty, nil, errors.New("unsupported Codex npm platform")
	}
	dir, err := os.MkdirTemp("", "pocketctl-codex-registry-")
	if err != nil {
		return empty, nil, err
	}
	defer os.RemoveAll(dir)
	run := func(args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "npm", args...)
		cmd.Dir = dir
		var output cappedNpmOutput
		cmd.Stdout = &output
		var stderr cappedNpmOutput
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			return nil, fmt.Errorf("npm %s %s: %w", args[0], args[1], err)
		}
		if output.overflow {
			return nil, errors.New("npm metadata exceeds size limit")
		}
		return output.buf.Bytes(), nil
	}
	var failures []error
	for _, pkg := range []struct{ name, version string }{{"@openai/codex", version + "-" + strings.TrimPrefix(platform, "codex-")}, {"@openai/" + platform, version}} {
		spec := pkg.name + "@" + pkg.version
		data, err := run("view", spec, "dist", "--json", "--fetch-retries=0")
		if err != nil {
			failures = append(failures, err)
			continue
		}
		var dist struct {
			Integrity    string
			UnpackedSize int64
		}
		if err := json.Unmarshal(data, &dist); err != nil || dist.UnpackedSize > maxCodexReleaseBytes {
			return empty, nil, errors.New("invalid npm release metadata or package exceeds size limit")
		}
		encoded, ok := strings.CutPrefix(dist.Integrity, "sha512-")
		digest, err := base64.StdEncoding.DecodeString(encoded)
		if !ok || err != nil || len(digest) != sha512.Size {
			return empty, nil, errors.New("npm registry package lacks valid SHA-512 integrity")
		}
		data, err = run("pack", spec, "--json", "--ignore-scripts", "--fetch-retries=0", "--pack-destination", dir)
		if err != nil {
			return empty, nil, err
		}
		var packed []struct{ Filename string }
		if json.Unmarshal(data, &packed) != nil || len(packed) != 1 || filepath.Base(packed[0].Filename) != packed[0].Filename || !strings.HasSuffix(packed[0].Filename, ".tgz") {
			return empty, nil, errors.New("unexpected npm pack response")
		}
		file, err := os.Open(filepath.Join(dir, packed[0].Filename))
		if err != nil {
			return empty, nil, err
		}
		defer file.Close()
		root, err := extractVerifiedNpmRelease(ctx, file, digest, dir, pkg.name, pkg.version, triple)
		if err != nil {
			return empty, nil, err
		}
		return p.prepareRelease(ctx, root, version, schema, expected)
	}
	return empty, nil, errors.Join(failures...)
}

type cappedNpmOutput struct {
	buf      bytes.Buffer
	overflow bool
}

func (b *cappedNpmOutput) Write(p []byte) (int, error) {
	n := len(p)
	left := (256 << 10) - b.buf.Len()
	if n > left {
		p = p[:left]
		b.overflow = true
	}
	_, err := b.buf.Write(p)
	return n, err
}

func extractVerifiedNpmRelease(ctx context.Context, file *os.File, expected []byte, dir, pkg, version, triple string) (string, error) {
	h := sha512.New()
	n, err := io.Copy(h, releaseReader{ctx, io.LimitReader(file, maxCodexReleaseBytes+1)})
	if err != nil {
		return "", err
	}
	if n > maxCodexReleaseBytes || !bytes.Equal(h.Sum(nil), expected) {
		return "", errors.New("npm archive integrity or size check failed")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	gz, err := gzip.NewReader(file)
	if err != nil {
		return "", err
	}
	defer gz.Close()
	tr := tar.NewReader(releaseReader{ctx, io.LimitReader(gz, maxCodexReleaseBytes+(16<<20))})
	prefix := "package/vendor/" + triple + "/"
	root := filepath.Join(dir, "unpacked")
	if err := os.Mkdir(root, 0700); err != nil {
		return "", err
	}
	haveMetadata := false
	var size int64
	for count := 0; ; count++ {
		entry, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		size += entry.Size
		if count >= maxCodexReleaseFiles || size > maxCodexReleaseBytes {
			return "", errors.New("npm archive exceeds package limits")
		}
		if entry.Name == "package/package.json" {
			var meta codexNpmMetadata
			if haveMetadata || entry.Size > 16<<10 || entry.Typeflag != tar.TypeReg || json.NewDecoder(tr).Decode(&meta) != nil || meta.Name != pkg || meta.Version != version {
				return "", errors.New("npm archive package identity mismatch")
			}
			haveMetadata = true
			continue
		}
		rel, keep := strings.CutPrefix(entry.Name, prefix)
		if !keep || rel == "" {
			continue
		}
		rel = strings.TrimSuffix(rel, "/")
		if path.Clean(rel) != rel || strings.ContainsAny(rel, "\\:") || !filepath.IsLocal(filepath.FromSlash(rel)) {
			return "", errors.New("unsafe Codex npm release path")
		}
		dst := filepath.Join(root, filepath.FromSlash(rel))
		if entry.Typeflag == tar.TypeDir {
			if err := os.MkdirAll(dst, 0700); err != nil {
				return "", err
			}
			continue
		}
		if entry.Typeflag != tar.TypeReg {
			return "", errors.New("unsupported special file in Codex npm release")
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			return "", err
		}
		mode := os.FileMode(0600)
		if entry.Mode&0111 != 0 {
			mode = 0700
		}
		f, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return "", err
		}
		_, copyErr := io.CopyN(f, tr, entry.Size)
		if err := errors.Join(copyErr, f.Close()); err != nil {
			return "", err
		}
	}
	if !haveMetadata {
		return "", errors.New("missing npm package identity")
	}
	return root, nil
}
