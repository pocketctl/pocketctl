package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
)

// Project runtimes own new remote-created threads. Legacy/terminal runtimes are
// never reconfigured or force-migrated to opt an existing thread into skills.
var projectGeneration atomic.Uint64

// Extra homes and project runtimes share a monotonic namespace. Assign every
// new process a number here, including replacements started in the same ms.
func nextScopedCodexGeneration(previous uint64) uint64 {
	for {
		last := projectGeneration.Load()
		next := max(uint64(time.Now().UnixMilli())*1000, last+1, previous+1)
		if projectGeneration.CompareAndSwap(last, next) {
			return next
		}
	}
}

func (c *codexCoordinator) privateProjectSupported(caps agentcontrol.CodexCapabilities) bool {
	return c.projectCwd != "" && c.startPrivateProject != nil && (caps.IdleOnlyContext || c.teamProject && caps.AtomicContext || PilotEnabled())
}

func (c *codexCoordinator) runtimeStatePath() string {
	if c.statePath != "" {
		return c.statePath
	}
	return daemon.CodexAppServerStatePath()
}
func (c *codexCoordinator) readState() (*daemon.CodexAppServerState, error) {
	return daemon.ReadCodexAppServerStateAt(c.runtimeStatePath())
}
func (c *codexCoordinator) removeState() error {
	err := os.Remove(c.runtimeStatePath())
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func projectRuntimeKey(cwd string) string {
	sum := sha256.Sum256([]byte(cwd))
	return hex.EncodeToString(sum[:16])
}

func projectRuntimeKeyForHome(cwd, homeID string, primary bool) string {
	if primary || homeID == "" {
		return projectRuntimeKey(cwd)
	}
	sum := sha256.Sum256([]byte(homeID + "\x00" + cwd))
	return hex.EncodeToString(sum[:16])
}
func projectStateDir() string {
	return filepath.Join(filepath.Dir(daemon.CodexAppServerStatePath()), "codex-project-runtimes")
}
func (p *CodexRuntimeProvider) projectCoordinator(cwd string) (*codexCoordinator, error) {
	return p.projectCoordinatorForHome(cwd, "")
}

func (p *CodexRuntimeProvider) projectCoordinatorForHome(cwd, homeID string) (*codexCoordinator, error) {
	return p.projectForScope(cwd, homeID, false, false)
}

func (p *CodexRuntimeProvider) projectForScope(cwd, homeID string, recovery, exclusive bool) (*codexCoordinator, error) {
	canonical, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, err
	}
	canonical, err = filepath.Abs(canonical)
	if err != nil {
		return nil, err
	}
	profile, err := p.profileForHomeID(homeID)
	if err != nil {
		return nil, err
	}
	key := projectRuntimeKeyForHome(canonical, profile.ID, profile.Primary)
	if recovery {
		key += cuRecoverySuffix
	}
	p.projectsMu.Lock()
	defer p.projectsMu.Unlock()
	if c := p.projects[key]; c != nil {
		if exclusive {
			return nil, errCURecovery
		}
		return c, nil
	}
	if len(p.projects) >= 32 {
		return nil, errors.New("Codex project runtime limit reached (32); close unused project runtimes before creating another")
	}
	if p.projects == nil {
		p.projects = make(map[string]*codexCoordinator)
	}
	c := p.coordinatorFactory(profile)
	c.configureCodexHome(profile)
	c.projectCwd = canonical
	c.recoveryProject = recovery
	c.scopedGeneration = true
	c.generation = nextScopedCodexGeneration(0)
	// Reserve this namespace for private, daemon-assigned Team workspaces, including after restart.
	parent := filepath.Dir(canonical)
	keyBytes, keyErr := hex.DecodeString(filepath.Base(canonical))
	if c.sm != nil && keyErr == nil && len(keyBytes) == 12 {
		c.sm.mu.RLock()
		roots := c.sm.cwdPolicy.Roots()
		c.sm.mu.RUnlock()
		c.teamProject = len(roots) > 0 && parent == filepath.Join(roots[0], ".pocketctl", "team")
	}
	c.statePath = filepath.Join(projectStateDir(), key+".state")
	if exclusive {
		if _, err := os.Lstat(c.statePath); c.teamProject || !os.IsNotExist(err) {
			return nil, errCURecovery
		}
	}
	p.projects[key] = c
	return c, nil
}
func (p *CodexRuntimeProvider) recoverProjects(ctx context.Context, plan UpdatePlan) error {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil {
		return err
	}
	if cfg.Codex.State != agentcontrol.StateEnabled {
		return nil
	}
	files, err := filepath.Glob(filepath.Join(projectStateDir(), "*.state"))
	if err != nil {
		return err
	}
	if len(files) == 0 {
		return nil
	}
	binary, version, err := p.resolve()
	if err != nil {
		return err
	}
	caps, err := p.probe(ctx, binary, version)
	if err != nil {
		return err
	}
	if !caps.Managed() {
		return errors.New("Codex managed capabilities are incomplete")
	}
	var recoveryErrors []error
	var projects []projectRecovery
	for _, file := range files {
		state, err := daemon.ReadCodexAppServerStateAt(file)
		if err != nil {
			recoveryErrors = append(recoveryErrors, fmt.Errorf("%s: %w", filepath.Base(file), err))
			continue
		}
		profile, profileErr := p.profileForHomeID(state.CodexHomeID)
		key := projectRuntimeKeyForHome(state.Cwd, profile.ID, profile.Primary)
		recovery := filepath.Base(file) == key+cuRecoverySuffix+".state"
		if profileErr != nil || state.Cwd == "" || (!recovery && filepath.Base(file) != key+".state") {
			recoveryErrors = append(recoveryErrors, errors.New("invalid Codex project runtime identity"))
			continue
		}
		var required []string
		for _, id := range state.Threads {
			if owner, ok := plan.Required[id]; ok && (owner.Kind == "codex" || owner.Kind == "codex-idle") {
				required = append(required, id)
			}
		}
		projects = append(projects, projectRecovery{name: filepath.Base(file), required: len(required) > 0, start: func(attempt context.Context) error {
			coord, err := p.projectForScope(state.Cwd, profile.ID, recovery, false)
			if err == nil {
				_, err = coord.ensureStarted(attempt, binary, version, caps)
			}
			for _, id := range required {
				if errors.Is(err, context.DeadlineExceeded) {
					p.projectTimeouts.Store(id, true)
				} else {
					p.projectTimeouts.Delete(id)
				}
			}
			return err
		}})
	}
	recoveryErrors = append(recoveryErrors, recoverProjectBatch(ctx, projects, plan.Live()))
	return errors.Join(recoveryErrors...)
}

type projectRecovery struct {
	name     string
	required bool
	start    func(context.Context) error
}

// Timeouts are retried only for required projects, after every other
// required owner has had its turn. Never restart a successful project.
func recoverProjectBatch(ctx context.Context, projects []projectRecovery, updating bool) error {
	var required, other []projectRecovery
	for _, p := range projects {
		if p.required {
			required = append(required, p)
		} else {
			other = append(other, p)
		}
	}
	var failures []error
	for _, batch := range [][]projectRecovery{required, other} {
		for round := 0; len(batch) > 0; round++ {
			if err := ctx.Err(); err != nil {
				return errors.Join(append(failures, err)...)
			}
			errs := startProjects(ctx, batch, updating)
			var retry []projectRecovery
			for i, err := range errs {
				if err == nil || errors.Is(err, errCodexRuntimeUpgradeDeferred) {
					continue
				}
				project := batch[i]
				if updating && project.required && round < 2 && errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
					retry = append(retry, project)
				} else {
					failures = append(failures, fmt.Errorf("project %s: %w", project.name, err))
				}
			}
			batch = retry
		}
	}
	return errors.Join(failures...)
}

func startProjects(ctx context.Context, projects []projectRecovery, updating bool) []error {
	errs := make([]error, len(projects))
	if !updating {
		for i, p := range projects {
			if ctx.Err() != nil {
				errs[i] = ctx.Err()
				break
			}
			errs[i] = p.start(ctx)
		}
		return errs
	}
	// Two workers share a queue so that one slow app-server cannot stall
	// every subsequent project in its lane. Bound both attempts and total time.
	work := make(chan int, len(projects))
	for i := range projects {
		work <- i
	}
	close(work)
	var group sync.WaitGroup
	for range min(2, len(projects)) {
		group.Go(func() {
			for i := range work {
				if ctx.Err() != nil {
					errs[i] = ctx.Err()
					return
				}
				attempt, cancel := context.WithTimeout(ctx, 15*time.Second)
				errs[i] = projects[i].start(attempt)
				cancel()
			}
		})
	}
	group.Wait()
	return errs
}

func (p *CodexRuntimeProvider) shutdownAll() error {
	p.lifecycleMu.Lock()
	p.stopped = true
	p.lifecycleMu.Unlock()
	p.projectsMu.Lock()
	coords := make([]*codexCoordinator, 0, len(p.projects))
	for _, c := range p.projects {
		coords = append(coords, c)
	}
	p.projectsMu.Unlock()
	var errs []error
	for _, c := range coords {
		errs = append(errs, c.shutdown())
	}
	for _, c := range p.terminalCoordinators() {
		errs = append(errs, c.shutdown())
	}
	return errors.Join(errs...)
}

// Extra roots are confined to this cwd's nearest repository below the user
// home, or to the cwd itself when there is no repository in scope.
func codexProjectSkillRoots(cwd string) ([]string, error) {
	canonical, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, err
	}
	cwd = canonical
	home, err := config.HomeDir()
	if err == nil {
		home, _ = filepath.EvalSymlinks(home)
	}
	// Home-level agent directories contain user state and are not project roots.
	if cwd == home {
		return nil, nil
	}
	root := cwd
	for dir := cwd; dir != home; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			root = dir
			break
		}
		if filepath.Dir(dir) == dir {
			break
		}
	}
	var roots []string
	count := 0
	for dir := cwd; ; dir = filepath.Dir(dir) {
		for _, name := range []string{".claude", ".codex"} {
			candidate := filepath.Join(dir, name)
			info, err := os.Stat(candidate)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return nil, err
			}
			if !info.IsDir() {
				continue
			}
			actual, err := filepath.EvalSymlinks(candidate)
			if err != nil {
				return nil, err
			}
			if !withinSkillProject(root, actual) {
				return nil, fmt.Errorf("skill root leaves project: %s", candidate)
			}
			err = filepath.WalkDir(actual, func(path string, entry fs.DirEntry, walkErr error) error {
				// Claude rotates debug logs and can leave debug/latest dangling.
				// Ignore only missing debug artifacts; live links still undergo
				// the same containment and directory checks as skill files.
				rel, _ := filepath.Rel(actual, path)
				debugArtifact := name == ".claude" && (rel == "debug" || strings.HasPrefix(rel, "debug"+string(filepath.Separator)))
				if walkErr != nil {
					if debugArtifact && os.IsNotExist(walkErr) {
						return nil
					}
					return walkErr
				}
				count++
				if count > 20000 {
					return errors.New("project skill discovery exceeds 20000 entries")
				}
				if strings.Count(rel, string(filepath.Separator)) > 32 {
					return errors.New("project skill discovery exceeds depth 32")
				}
				if entry.Type()&os.ModeSymlink != 0 {
					target, err := filepath.EvalSymlinks(path)
					if err != nil {
						if debugArtifact && os.IsNotExist(err) {
							return nil
						}
						return err
					}
					info, err := os.Stat(target)
					if err != nil {
						return err
					}
					// WalkDir does not follow directory symlinks, whereas the
					// native loader may. Reject these rather than leaving a
					// nested escape unvalidated.
					if info.IsDir() {
						return fmt.Errorf("skill directory symlink is unsupported: %s", path)
					}
					if !withinSkillProject(root, target) {
						return fmt.Errorf("skill symlink leaves project: %s", path)
					}
				}
				return nil
			})
			if err != nil {
				return nil, err
			}
			roots = append(roots, actual)
		}
		if dir == root || filepath.Dir(dir) == dir {
			break
		}
	}
	return roots, nil
}
func withinSkillProject(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
func (c *codexCoordinator) configureProjectSkills(ctx context.Context, client codexRuntimeClient) error {
	roots, err := codexProjectSkillRoots(c.projectCwd)
	if err != nil {
		return fmt.Errorf("codex_project_skills_invalid: %w", err)
	}
	if roots == nil {
		roots = []string{}
	}
	return client.Call(ctx, "skills/extraRoots/set", map[string]any{"extraRoots": roots}, nil)
}

// RefreshIdleProjects upgrades existing project processes one at a time. Busy
// projects retain their generation and request another pass.
func (p *CodexRuntimeProvider) RefreshIdleProjects(ctx context.Context) (pending bool, err error) {
	p.projectsMu.Lock()
	coords := make([]*codexCoordinator, 0, len(p.projects))
	for _, c := range p.projects {
		coords = append(coords, c)
	}
	p.projectsMu.Unlock()
	if len(coords) == 0 {
		return false, nil
	}
	cfg, err := agentcontrol.LoadConfig()
	if err != nil || cfg.Codex.State != agentcontrol.StateEnabled {
		return false, err
	}
	binary, version, err := p.resolve()
	if err != nil {
		return false, err
	}
	caps, err := p.probe(ctx, binary, version)
	if err != nil {
		return false, err
	}
	if !caps.Managed() {
		return false, errors.New("upgraded Codex lacks managed runtime capabilities")
	}
	var failures []error
	for _, coord := range coords {
		if err := ctx.Err(); err != nil {
			return true, errors.Join(append(failures, err)...)
		}
		coord.mu.Lock()
		if coord.runtime != nil && coord.runtime.Client != nil && !codexRuntimeCompatible(coord.binary, coord.version, coord.schemaHash, binary, version, caps.SchemaHash) {
			_, err := coord.ensureStartedLocked(ctx, binary, version, caps, false)
			if errors.Is(err, errCodexRuntimeUpgradeDeferred) {
				pending = true
			} else if err != nil {
				failures = append(failures, fmt.Errorf("Codex project %s: %w", coord.projectCwd, err))
			}
		}
		coord.mu.Unlock()
	}
	return pending, errors.Join(failures...)
}
