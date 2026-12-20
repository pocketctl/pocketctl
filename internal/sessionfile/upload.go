package sessionfile

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

type metadata struct {
	GeneratedAt time.Time `json:"generatedAt"`
	ID          string    `json:"fileId"`
	Generation  int64     `json:"generation"`
	Name        string    `json:"name"`
	Format      string    `json:"format"`
	Turn        string    `json:"turnId"`
	Hashes      []string  `json:"pathHashes"`
	Size        int       `json:"size"`
	SHA         string    `json:"sha256"`
	Failure     string    `json:"failure,omitempty"`
}

type response struct {
	State    string `json:"state"`
	UploadID string `json:"uploadId"`
}

func relayOrigin(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errPrivate
	}
	switch u.Scheme {
	case "wss":
		u.Scheme = "https"
	case "ws":
		if u.Hostname() != "localhost" && !net.ParseIP(u.Hostname()).IsLoopback() {
			return "", errPrivate
		}
		u.Scheme = "http"
	default:
		return "", errPrivate
	}
	return u.Scheme + "://" + u.Host, nil
}

var errMissing = errors.New("session unavailable")
var errDenied = errors.New("file request rejected")
var errTransfer = errors.New("file transfer failed")

func (m *Manager) request(ctx context.Context, token, method, path string, data []byte) (out response, err error) {
	if ctx.Err() != nil {
		return out, errTransfer
	}
	req, err := http.NewRequestWithContext(ctx, method, m.origin+"/api/v1/daemon/"+path, bytes.NewReader(data))
	if err != nil {
		return out, errTransfer
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	if method == http.MethodPut {
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	resp, err := m.options.HTTP.Do(req)
	if err != nil {
		return out, errTransfer
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	if resp.StatusCode == http.StatusNotFound {
		return out, errMissing
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 500 && resp.StatusCode != 429 && resp.StatusCode != 408 {
		return out, errDenied
	}
	if err != nil || len(body) > 4096 || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return out, errTransfer
	}
	if len(body) > 0 && json.Unmarshal(body, &out) != nil {
		return out, errTransfer
	}
	return out, nil
}

func (m *Manager) upload(l *lease, r record, data []byte, format, reason string) string {
	ctx, cancel := context.WithTimeout(l, 60*time.Second)
	defer cancel()
	meta := metadata{GeneratedAt: r.At.UTC(), ID: r.ID, Generation: r.Generation, Name: filepath.Base(r.Relative), Format: format, Turn: r.Turn, Hashes: r.hashes(), Size: len(data), Failure: reason}
	if len(data) > 0 {
		meta.SHA = SHA(data)
	}
	if r.SnapshotFor != "" {
		meta.Name = filepath.Base(r.SnapshotFor) + filepath.Ext(r.Relative)
	}
	raw, _ := json.Marshal(meta)
	// A new session's discovery travels over the durable event channel and
	// may still be pending. Only repeat fresh metadata, never a PUT body.
	path := "sessions/" + url.PathEscape(r.Session) + "/files/uploads"
	reply, err := m.request(ctx, l.token, http.MethodPost, path, raw)
	for _, delay := range []time.Duration{250 * time.Millisecond, 750 * time.Millisecond, 2 * time.Second} {
		if !errors.Is(err, errMissing) || time.Since(r.At) > 15*time.Second {
			break
		}
		select {
		case <-ctx.Done():
			return "unconfirmed"
		case <-time.After(delay):
		}
		reply, err = m.request(ctx, l.token, http.MethodPost, path, raw)
	}
	if err != nil {
		if errors.Is(err, errTransfer) {
			return "unconfirmed"
		}
		return ""
	}
	if reply.State != "uploading" || reason != "" || len(data) == 0 {
		return reply.State
	}
	id, err := uuid.Parse(reply.UploadID)
	if err != nil || id == uuid.Nil || id.String() != strings.ToLower(reply.UploadID) {
		return ""
	}
	prefix := "file-uploads/" + id.String() + "/"
	if _, err := m.request(ctx, l.token, http.MethodPut, prefix+"body", data); err != nil {
		_, _ = m.request(ctx, l.token, http.MethodPost, prefix+"fail", []byte("{}"))
		return ""
	}
	// A lost acknowledgement must not trigger a second body transfer. Retrying
	// the same idempotent commit resolves a successful but unobserved response.
	for attempt := 0; attempt < 2 && ctx.Err() == nil; attempt++ {
		reply, err = m.request(ctx, l.token, http.MethodPost, prefix+"commit", []byte("{}"))
		if err == nil {
			return reply.State
		}
	}
	return ""
}
