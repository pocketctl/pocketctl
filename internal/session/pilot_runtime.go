package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// A manually provisioned, local-only allocation. No directory is created
// from a command. The caller must also check the live account grant.
type PilotRoot struct {
	Home      string
	Cwd       string
	Workspace string
	Role      string
	Create    bool
}
type PilotManifest struct {
	Account   string
	Host      string
	ModelPort int
	Roots     []PilotRoot
}

func PilotEnabled() bool { return os.Getenv("POCKETCTL_PILOT_RUNTIME") != "" }

var ErrPilotDenied = errors.New("local pilot execution not authorized")

func ReadPilotManifest() (PilotManifest, error) {
	var m PilotManifest
	path := os.Getenv("POCKETCTL_PILOT_RUNTIME")
	if runtime.GOOS != "darwin" || !filepath.IsAbs(path) {
		return m, ErrPilotDenied
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return m, ErrPilotDenied
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &m) != nil || m.Account == "" || m.Host == "" || m.ModelPort < 1024 || m.ModelPort > 65535 || len(m.Roots) == 0 {
		return m, ErrPilotDenied
	}
	paths := []string{}
	for _, r := range m.Roots {
		if r.Role != "source" && r.Role != "execute" && r.Role != "review" || r.Role == "source" && r.Create {
			return m, ErrPilotDenied
		}
		for _, p := range []string{r.Cwd, r.Home} {
			real, e := filepath.EvalSymlinks(p)
			st, se := os.Stat(p)
			if e != nil || se != nil || real != p || !filepath.IsAbs(p) || p == "/" || !st.IsDir() || st.Mode().Perm()&0077 != 0 || strings.ContainsAny(p, "\n\r\x00") {
				return m, ErrPilotDenied
			}
			for _, prior := range paths {
				if strings.HasPrefix(p+"/", prior+"/") || strings.HasPrefix(prior+"/", p+"/") {
					return m, ErrPilotDenied
				}
			}
			paths = append(paths, p)
		}
		if key := pilotWorkspace(m.Host, r.Cwd); key == "" || key != r.Workspace {
			return m, ErrPilotDenied
		}
	}
	return m, nil
}
func (r PilotRoot) HomeID() string {
	for _, h := range adapter.CodexHomeProfiles() {
		if h.Home == r.Home {
			return h.ID
		}
	}
	return ""
}
func (r PilotRoot) Current() bool {
	m, err := ReadPilotManifest()
	if err != nil {
		return false
	}
	for _, x := range m.Roots {
		if x == r {
			return true
		}
	}
	return false
}
func (sm *SessionManager) PilotRuntime(id string) (PilotRoot, string, bool) {
	sm.mu.RLock()
	ps := sm.sessions[id]
	if ps == nil {
		sm.mu.RUnlock()
		return PilotRoot{}, "", false
	}
	b, ok := ps.Backend.(*CodexAppServerBackend)
	cwd, home := ps.Cwd, ps.CodexHomeID
	sm.mu.RUnlock()
	if !ok || b == nil || b.coord == nil {
		return PilotRoot{}, "", false
	}
	c := b.coord
	c.mu.Lock()
	rt := c.runtime
	good := !c.shuttingDown && !c.teamProject && rt != nil && rt.Client == b.client && b.generation == c.generation && rt.pilot != nil
	c.mu.Unlock()
	if !good {
		return PilotRoot{}, "", false
	}
	r := *rt.pilot
	if r.Cwd != cwd || !r.Current() || r.HomeID() != home || home == "" || r.Role != "source" && !rt.PrivateStdio || !codexProcessBirthMatches(rt.PID, rt.ProcessStartIdentity) {
		return PilotRoot{}, "", false
	}
	return r, fmt.Sprintf("%s/%d/%d/%s", home, rt.PID, b.generation, rt.ProcessStartIdentity), true
}

type pilotKey struct{}
type pilotPermit struct {
	root  PilotRoot
	check func() bool
}

func PilotContext(ctx context.Context, r PilotRoot, check func() bool) context.Context {
	return context.WithValue(ctx, pilotKey{}, pilotPermit{r, check})
}
func (b *CodexAppServerBackend) pilotWrite(ctx context.Context, cwd string) bool {
	if !PilotEnabled() {
		return true
	}
	grant, ok := ctx.Value(pilotKey{}).(pilotPermit)
	if !ok || grant.root.Cwd != cwd || !grant.root.Current() || !grant.check() {
		return false
	}
	b.coord.mu.Lock()
	defer b.coord.mu.Unlock()
	rt := b.coord.runtime
	return rt != nil && (grant.root.Role != "review" || rt.PrivateStdio) && rt.pilot != nil && *rt.pilot == grant.root && b.client == rt.Client && b.generation == b.coord.generation
}

type pilotDecisionKey struct{}
type pilotDecision struct{ session, request, turn string }

func PilotDecisionContext(ctx context.Context, id, request, turn string) context.Context {
	return context.WithValue(ctx, pilotDecisionKey{}, pilotDecision{id, request, turn})
}

// This pilot only supports an explicit human rejection or cancellation of a Codex command.
// Neither fallback hooks nor another broker can consume the authorization.
func (sm *SessionManager) ResolvePilotApproval(ctx context.Context, id, request, action string) error {
	grant, ok := ctx.Value(pilotKey{}).(pilotPermit)
	if !PilotEnabled() || !ok || (action != "reject" && action != "cancel") || !grant.check() {
		return ErrPilotDenied
	}
	broker := sm.codexInteractionBroker(id)
	if broker == nil {
		return ErrPilotDenied
	}
	return broker.ResolveApproval(ctx, id, request, action)
}

func pilotDecisionMatches(ctx context.Context, p *codexPendingInteraction, action, current string) bool {
	d, ok := ctx.Value(pilotDecisionKey{}).(pilotDecision)
	return ok && p != nil && (action == "reject" || action == "cancel") && p.kind == codexApprovalCommand && !p.computerUse &&
		p.threadID == d.session && p.publicID == d.request && p.turnID != "" && d.turn == current &&
		logicalCodexTurnID(d.session, p.turnID) == current
}

func (c *codexInteractions) pilotDecisionLive(ctx context.Context, p *codexPendingInteraction, action string) bool {
	grant, ok := ctx.Value(pilotKey{}).(pilotPermit)
	if !ok || ctx.Err() != nil || c.sm == nil || c.sm.codexInteractionBroker(p.threadID) != c || !grant.check() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed.Load() && !c.stoppedLocked(p) && !c.unverifiedLocked(p) &&
		pilotDecisionMatches(ctx, p, action, c.decisionTurns[p.threadID])
}

// FreshPilotReviewer requires a locally witnessed empty native thread/start.
// Reconstructed, resumed and forked sessions never inherit that witness.
func (sm *SessionManager) FreshPilotReviewer(id string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	s := sm.sessions[id]
	if s == nil {
		return false
	}
	b, ok := s.Backend.(*CodexAppServerBackend)
	if !ok || b == nil || b.freshReviewer == nil || !b.freshReviewer.Load() {
		return false
	}
	active, revision := b.coord.turnSnapshot(id)
	return active == "" && revision == 0
}
