// Package update handles daemon self-update: version checking,
// binary download with SHA256 verification, and safe replacement.
package update

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/i18n"
	"github.com/pocketctl/pocketctl/internal/service"
	"github.com/pocketctl/pocketctl/internal/session"
)

const (
	// GitHub Release (global source for both API and download)
	githubAPI = "https://api.github.com/repos/pocketctl/pocketctl/releases"
	githubDL  = "https://github.com/pocketctl/pocketctl/releases/download"

	defaultBin           = "pocketctl"
	maxDownloadRetries   = 3 // retry count per URL on transient download errors
	maxChecksumBodySize  = 1 << 10
	mirrorLatestTimeout  = 2 * time.Second
	maxMirrorIndexSize   = 4 << 10
	maxLatestReleaseSize = 8 << 20
)

// Base URLs are package variables so tests can point them
// at local fixtures. Only these holders are mutable — the trust rule is not:
// digests are accepted exclusively from the official GitHub API or the
// official GitHub-direct .sha256 sidecar; mirror sidecars are never trusted.
var (
	releaseDownloadBase = "https://pocketctl.me/releases"
	githubAPIBase       = githubAPI
	githubDLBase        = githubDL
)

// apiClient has a short timeout so version checks won't hang when GitHub
// is unreachable.
var apiClient = &http.Client{Timeout: 10 * time.Second}

// Download deadlines and inactivity cancellation are applied per request.
var downloadClient = &http.Client{}

// CheckLatest prefers the mirrored stable release index, with a GitHub fallback.
func CheckLatest() (tag string, err error) {
	return CheckLatestContext(context.Background())
}

// CheckLatestContext lets status impose a short deadline without changing the
// explicit update command's timeout.
func CheckLatestContext(ctx context.Context) (string, error) {
	mirrorContext, cancel := context.WithTimeout(ctx, mirrorLatestTimeout)
	tag, mirrorErr := queryLatestTag(mirrorContext, releaseDownloadBase+"/latest.json", maxMirrorIndexSize)
	cancel()
	if mirrorErr == nil {
		parts := parseVersion(tag)
		if strings.HasPrefix(tag, "v") && parts != nil && parts[4] == "" && parts[5] == "" {
			return tag, nil
		}
	}
	return queryLatestTag(ctx, githubAPIBase+"/latest", maxLatestReleaseSize)
}

func queryLatestTag(ctx context.Context, url string, maxBytes int64) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := apiClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%s returned %s", url, resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return "", err
	}
	if int64(len(body)) > maxBytes {
		return "", fmt.Errorf("latest release response exceeds %d bytes", maxBytes)
	}
	var rel struct {
		TagName string `json:"tag_name"`
	}
	if err := json.Unmarshal(body, &rel); err != nil {
		return "", err
	}
	if rel.TagName == "" {
		return "", fmt.Errorf("empty tag_name in response from %s", url)
	}
	return rel.TagName, nil
}

// CheckVersion verifies a specific version tag exists on GitHub and that the
// release carries a verifiable official checksum for this platform's asset.
func CheckVersion(version string) (tag string, err error) {
	if !strings.HasPrefix(version, "v") || parseVersion(version) == nil {
		return "", fmt.Errorf("version must be a complete semantic version starting with 'v', got: %s", version)
	}
	if err := queryVersionTagStatus(githubAPIBase, version); err != nil {
		return "", err
	}
	if _, _, err := resolveOfficialChecksum(version, platformAssetName()); err != nil {
		return "", err
	}
	return version, nil
}

// queryVersionTagStatus confirms a tag exists on the official release API.
func queryVersionTagStatus(api, version string) error {
	url := fmt.Sprintf("%s/tags/%s", api, version)
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("Accept", "application/json")
	resp, err := apiClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return fmt.Errorf("version %s not found on %s", version, api)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s returned %s", api, resp.Status)
	}
	return nil
}

// BinaryInfo describes a downloadable binary.
type BinaryInfo struct {
	OS   string
	Arch string
	// URL is the primary download candidate.
	URL string
	// FallbackURLs are tried (in order) if URL fails to download or verify.
	FallbackURLs []string
	// SHA is the official SHA256 checksum. It comes from the GitHub release
	// API asset digest (or, for legacy releases without digests, the official
	// GitHub-direct .sha256 sidecar) — never from a mirror.
	SHA string
	// Size is the official asset size in bytes (0 = unknown, legacy fallback).
	Size int64
	Name string // binary filename (e.g. pocketctl_darwin_arm64)
}

func platformAssetName() string {
	goos := runtime.GOOS
	goarch := runtime.GOARCH
	switch goarch {
	case "x86_64":
		goarch = "amd64"
	case "aarch64":
		goarch = "arm64"
	}
	return fmt.Sprintf("pocketctl_%s_%s", goos, goarch)
}

type officialAsset struct {
	Name   string `json:"name"`
	Digest string `json:"digest"`
	Size   int64  `json:"size"`
}

// resolveOfficialChecksum obtains the trusted digest for one asset:
// first from the official GitHub release API metadata, then — only for legacy
// releases that predate asset digests — from the official GitHub-direct
// .sha256 sidecar. Mirror-sidecar fallbacks are structurally impossible here.
func resolveOfficialChecksum(tag, assetName string) (shaHex string, size int64, err error) {
	url := fmt.Sprintf("%s/tags/%s", githubAPIBase, tag)
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := apiClient.Do(req)
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var rel struct {
				Assets []officialAsset `json:"assets"`
			}
			if jsonErr := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&rel); jsonErr == nil {
				for _, a := range rel.Assets {
					if a.Name != assetName {
						continue
					}
					if a.Digest != "" {
						hex, digestErr := parseDigest(a.Digest)
						if digestErr != nil {
							return "", 0, digestErr
						}
						if a.Size <= 0 {
							return "", 0, fmt.Errorf("official asset %s has invalid size %d", assetName, a.Size)
						}
						return hex, a.Size, nil
					}
					break // exact asset found but no digest: legacy release
				}
			}
		}
	}

	// Legacy path: only the official GitHub-direct sidecar may establish trust.
	sidecarURL := fmt.Sprintf("%s/%s/%s.sha256", githubDLBase, tag, assetName)
	hex, sidecarErr := fetchSHA256(sidecarURL)
	if sidecarErr != nil {
		return "", 0, fmt.Errorf("cannot establish a trusted checksum chain: official release metadata and direct sidecar unavailable for %s (%v / %v)", assetName, err, sidecarErr)
	}
	return hex, 0, nil
}

// parseDigest validates a GitHub asset digest of the form sha256:<64 hex>.
func parseDigest(digest string) (string, error) {
	prefix := "sha256:"
	if !strings.HasPrefix(digest, prefix) {
		return "", fmt.Errorf("official digest must be sha256:<64 hex>, got %q", digest)
	}
	hex := strings.TrimPrefix(digest, prefix)
	if len(hex) != 64 {
		return "", fmt.Errorf("official digest must be sha256:<64 hex>, got %q", digest)
	}
	for _, c := range hex {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return "", fmt.Errorf("official digest contains non-hex characters: %q", digest)
		}
	}
	return hex, nil
}

// ResolveBinary builds the ordered download candidate list and pins the
// official checksum the bytes must match, regardless of which candidate
// serves them. Mirrors only ever contribute URLs, never trust.
func ResolveBinary(tag string) (*BinaryInfo, error) {
	name := platformAssetName()
	ghURL := fmt.Sprintf("%s/%s/%s", githubDLBase, tag, name)

	sha, size, err := resolveOfficialChecksum(tag, name)
	if err != nil {
		return nil, err
	}

	return &BinaryInfo{
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		URL:          fmt.Sprintf("%s/%s/%s", releaseDownloadBase, tag, name),
		FallbackURLs: []string{ghURL},
		SHA:          sha,
		Size:         size,
		Name:         name,
	}, nil
}

// ReplaceBinary safely replaces the running binary with a new one at tmpPath.
// On success it removes the temp file and returns nil.
func ReplaceBinary(tmpPath string) error {
	realPath, err := ExecutablePath()
	if err != nil {
		return err
	}
	sha, err := fileSHA256(tmpPath)
	if err != nil {
		return err
	}
	if err := InstallVerified(tmpPath, realPath, sha); err != nil {
		return err
	}
	return os.Remove(tmpPath)
}

// DaemonProcessController is the authoritative daemon lifecycle surface the
// updater must reuse. The daemon package's implementation verifies the PID
// file against the singleton lock's owner token and process-start identity;
// the updater never signals a PID it merely read from disk.
type DaemonProcessController interface {
	RuntimeStatus() (pid int, running bool, err error)
	Stop() error
}

type daemonProcessAdapter struct {
	status func() (int, bool, error)
	stop   func() error
}

func (a daemonProcessAdapter) RuntimeStatus() (int, bool, error) { return a.status() }
func (a daemonProcessAdapter) Stop() error                       { return a.stop() }

// daemonProcesses is swappable for tests.
var daemonProcesses DaemonProcessController = daemonProcessAdapter{
	status: daemon.RuntimeStatus,
	stop:   daemon.StopForUpdate,
}

// startDaemonAfterUpdate is swappable for tests.
var startDaemonAfterUpdate = func(args []string) (int, error) {
	execPath, err := os.Executable()
	if err != nil {
		return 0, err
	}
	cmd := exec.Command(execPath, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	return cmd.Process.Pid, nil
}

var prepareLaunchAgentUpdate = service.PrepareLaunchAgentUpdate

// RestartDaemon restarts the daemon only after the daemon package's verified
// lifecycle authority confirms it was running and has been safely stopped.
// For a LaunchAgent it returns the original policy for post-restart verification.
func RestartDaemon() (*config.DaemonSecurityPolicy, error) {
	pid, running, err := daemonProcesses.RuntimeStatus()
	if err != nil {
		return nil, fmt.Errorf("abort daemon restart, runtime status uncertain: %w", err)
	}
	if !running {
		fmt.Println(i18n.T("update.daemon_idle"))
		return nil, nil
	}
	policy, err := config.LoadDaemonSecurityPolicy()
	if err != nil {
		return nil, fmt.Errorf("abort daemon restart, load security policy: %w", err)
	}
	validatedPolicy, err := session.NewCwdPolicy(policy.AllowedCwdRoots)
	if err != nil {
		return nil, fmt.Errorf("abort daemon restart, validate security policy: %w", err)
	}
	if !slices.Equal(validatedPolicy.Roots(), policy.AllowedCwdRoots) {
		return nil, fmt.Errorf("abort daemon restart, persisted security policy is not canonical")
	}
	restartArgs := []string{"daemon", "start"}
	for _, root := range policy.AllowedCwdRoots {
		restartArgs = append(restartArgs, "--allowed-cwd-root", root)
	}
	if policy.AllowDangerousRemotePermissions {
		restartArgs = append(restartArgs, "--allow-dangerous-remote-permissions")
	}
	restartArgs = append(restartArgs, "--trusted-action-policy", policy.TrustedActionPolicy)

	executable, err := ExecutablePath()
	if err != nil {
		return nil, err
	}
	restartService, err := prepareLaunchAgentUpdate(pid, executable)
	if err != nil {
		return nil, err
	}

	fmt.Println(i18n.T("update.daemon_restarting", pid))
	if err := daemonProcesses.Stop(); err != nil {
		return nil, fmt.Errorf("stop daemon before restart (PID %d): %w", pid, err)
	}

	if restartService != nil {
		return &policy, restartService()
	}
	newPid, err := startDaemonAfterUpdate(restartArgs)
	if err != nil {
		return nil, fmt.Errorf("restart daemon: %w", err)
	}
	fmt.Println(i18n.T("update.daemon_restarted", newPid))
	return nil, nil
}

// --- helpers ---

// fetchSHA256 fetches a checksum sidecar from an official GitHub-direct URL
// with a bounded, status-checked, timeout-guarded client.
func fetchSHA256(url string) (string, error) {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return "", err
	}
	resp, err := apiClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %s", resp.Status)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxChecksumBodySize))
	if err != nil {
		return "", err
	}

	return strings.TrimSpace(strings.Split(string(body), " ")[0]), nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

// (isDaemonRunning/killDaemon/waitForExit PID-trust helpers were removed in H-6.)
