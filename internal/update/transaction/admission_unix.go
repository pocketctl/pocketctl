//go:build linux || darwin

package transaction

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/update"
)

type barrier struct {
	ID, Token, Challenge string
	Probe                bool
}

type receipt struct {
	barrier
	Busy bool // also read legacy v1 receipts
	Plan session.UpdatePlan
}

type recovery struct{ Token, Challenge string }

func TakeHandoff() (*session.DaemonHandoff, error) {
	handoff, err := session.TakeDaemonHandoff()
	if err != nil || handoff == nil {
		return nil, err
	}
	var gate barrier
	if load(gatePath(), &gate) != nil || !validID(gate.ID) || gate.ID != handoff.Task || gate.Challenge != handoff.Challenge {
		return nil, errors.New("missing or stale update transaction")
	}
	r, err := journal(filepath.Dir(gatePath()), gate.ID)
	if err != nil || !r.HandoffSupported || r.challenge(false) != gate || !r.Plan.Live() ||
		(r.Phase != "switching" && r.Phase != "rolling_back") {
		return nil, errors.New("unexpected daemon handoff transaction")
	}
	return handoff, nil
}

// A rollback handoff contains only surviving sessions. Use the original
// journal for priority, including projects the candidate never recovered.
func StartupRecovery(st daemon.DaemonState) (session.UpdatePlan, time.Time) {
	var gate barrier
	if load(gatePath(), &gate) == nil && validID(gate.ID) {
		r, err := journal(filepath.Dir(gatePath()), gate.ID)
		if err == nil && r.challenge(false) == gate && r.InitialToken != st.RuntimeInstanceToken &&
			r.DaemonID == st.DaemonID && r.Account == st.AccountID && r.Relay == st.RelayURL &&
			((r.Phase == "switching" && sameVersion(st.Version, r.Target)) ||
				(r.Phase == "rolling_back" && sameVersion(st.Version, r.Source))) && r.Plan.Live() {
			return r.Plan, r.Deadline
		}
	}
	return session.UpdatePlan{}, time.Time{}
}

func (r *record) challenge(probe bool) barrier {
	return barrier{ID: r.ID, Token: r.InitialToken, Challenge: r.Challenge, Probe: probe}
}

func (r *record) gate(base string) error {
	return save(filepath.Join(base, "cutover.json"), r.challenge(false), 0600)
}

func (r *record) ensureGate(base string) error {
	var b barrier
	if err := load(filepath.Join(base, "cutover.json"), &b); os.IsNotExist(err) {
		return r.gate(base)
	} else if err != nil {
		return err
	}
	if b != r.challenge(false) {
		return errors.New("unexpected update barrier")
	}
	return nil
}

func (r *record) waiting() bool {
	switch r.Detail {
	case "checking_sessions", "waiting_for_sessions", "waiting_for_interaction", "waiting_for_compatible_sessions":
		return r.Phase == "preparing" || r.Phase == "switching"
	}
	return false
}

func (r *record) probe(base string, now time.Time) error {
	r.Challenge = uuid.NewString()
	r.Deadline = now.Add(30 * time.Second)
	if err := r.transition(base, r.Phase, "checking_sessions"); err != nil {
		return err
	}
	return r.publishProbe(base)
}

func (r *record) publishProbe(base string) error {
	if err := r.removeGate(base, "cutover.json"); err != nil {
		return err
	}
	return save(filepath.Join(base, "probe.json"), r.challenge(true), 0600)
}

func (r *record) awaitReadiness(base string, now time.Time) error {
	if now.After(r.WaitUntil) {
		return r.finish(base, "failed", "session_wait_expired")
	}
	if now.After(r.Deadline) {
		return r.finish(base, "failed", "idle_check_timeout")
	}
	var b barrier
	if load(filepath.Join(base, "probe.json"), &b) != nil || b != r.challenge(true) {
		return r.publishProbe(base)
	}
	var ack receipt
	if err := load(filepath.Join(r.dir(base), "admission.json"), &ack); err != nil || ack.barrier != b {
		return nil
	}
	reason := ack.Plan.Wait
	if reason == "" && ack.Busy {
		reason = "waiting_for_sessions"
	}
	if reason == "" && !r.HandoffSupported && ack.Plan.Live() {
		reason = "waiting_for_compatible_sessions"
	}
	if reason != "" {
		// Reissue after each response. A dead/replaced service must not keep
		// the job alive by replaying its last busy receipt.
		r.Challenge = uuid.NewString()
		r.Deadline = now.Add(30 * time.Second)
		if err := r.transition(base, r.Phase, reason); err != nil {
			return err
		}
		return r.publishProbe(base)
	}
	if r.Elevated && r.Phase == "preparing" {
		if err := r.removeGate(base, "probe.json"); err != nil {
			return err
		}
		return r.transition(base, "preparing", "requesting_authorization")
	}
	if r.Elevated {
		permit, err := readPermit(brokerDir(r.Executable, r.ID))
		if err != nil || permit.TargetMismatch(r) || permit.State != "armed" || now.After(permit.Deadline) {
			return r.finish(base, "failed", "authorization_expired")
		}
	}
	return r.beginCutover(base, now)
}

func (r *record) beginCutover(base string, now time.Time) error {
	r.Challenge = uuid.NewString()
	r.Deadline = now.Add(30 * time.Second)
	if err := r.transition(base, "switching", "waiting_for_idle_host"); err != nil {
		return err
	}
	if err := r.gate(base); err != nil {
		return err
	}
	return r.removeGate(base, "probe.json")
}

// Admission runs inside the actual service. A probe never holds the fence:
// the owner can answer approvals, finish turns and continue using the host.
func Admission(ctx context.Context, sm *session.SessionManager, refresh func() error) {
	exe, err := update.ExecutablePath()
	if err != nil {
		return
	}
	base := filepath.Dir(gatePath())
	tick := time.NewTicker(350 * time.Millisecond)
	defer tick.Stop()
	var last barrier
	var proved recovery
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		var b barrier
		if err := load(gatePath(), &b); os.IsNotExist(err) {
			if load(filepath.Join(base, "probe.json"), &b) != nil || !b.Probe {
				continue
			}
		} else if err != nil || b.Probe {
			continue
		}
		if !validID(b.ID) || b.Probe && last == b {
			continue
		}
		st, err := daemon.ReadState()
		if err != nil || st.PID != os.Getpid() {
			continue
		}
		if ok, err := daemon.VerifyRuntimeIdentity(st.PID, st.RuntimeInstanceToken); err != nil || !ok {
			continue
		}
		if st.RuntimeInstanceToken == b.Token && last != b {
			if err := refresh(); err != nil {
				slog.Warn("daemon update snapshot unavailable", "error", err)
				continue
			}
			plan := sm.UpdatePlan(!b.Probe)
			ack := receipt{barrier: b, Busy: plan.Wait != "", Plan: plan}
			if save(filepath.Join(base, b.ID, "admission.json"), ack, 0600) == nil {
				last = b
			}
			continue
		}
		if b.Probe {
			continue
		}
		r, err := journal(base, b.ID)
		if err != nil || r.challenge(false) != b || !r.Plan.Live() || !r.HandoffSupported ||
			r.Executable != exe || r.Account != st.AccountID || r.DaemonID != st.DaemonID || r.Relay != st.RelayURL {
			continue
		}
		if st.RuntimeInstanceToken != b.Token && proved.Token != st.RuntimeInstanceToken && sm.RecoveredUpdate(r.Plan) {
			proof := recovery{Token: st.RuntimeInstanceToken, Challenge: b.Challenge}
			if refresh() == nil && save(filepath.Join(r.dir(base), "recovered.json"), proof, 0600) == nil {
				proved = proof
			}
		}
		target := r.Phase == "switching" && r.Detail == "candidate_start_requested" && st.RuntimeInstanceToken == b.Token
		restore := r.Phase == "rolling_back" && r.RollbackStarts > 0 && (sameVersion(st.Version, r.Target) || st.RuntimeInstanceToken == b.Token)
		if !target && !restore {
			continue
		}
		if err := r.reexec(sm, restore); err != nil {
			slog.Warn("daemon update handoff deferred", "error", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}
}

func (r *record) reexec(sm *session.SessionManager, restore bool) error {
	if time.Now().After(r.Deadline) || daemon.ExplicitStopIntentActive() {
		return errors.New("update intent expired")
	}
	expected := r.NewSHA
	if restore {
		expected = r.OldSHA
	}
	if err := r.verifySettings(); err != nil {
		return err
	}
	if sha, err := digest(r.Executable); err != nil || sha != expected {
		return errors.New("installed image changed")
	}
	return sm.ExecDaemonUpdate(r.Executable, r.ID, r.Challenge, r.Plan, restore)
}

// A retired worker has released the barrier. Recreate only the proof, never
// the gate, and require a new runtime of the same account on this host.
// confirmWithSessions rechecks the service, executable digest and proof
// under the same journal lock before acknowledging the rollback.
func (r *record) proveLateRecovery(base string, sm *session.SessionManager) error {
	if _, err := os.Lstat(filepath.Join(base, "cutover.json")); !os.IsNotExist(err) {
		return errors.New("cutover still active")
	}
	st, err := daemon.ReadState()
	if err != nil || st.PID != os.Getpid() || st.RuntimeInstanceToken == "" || st.RuntimeInstanceToken == r.InitialToken ||
		!sameVersion(st.Version, r.Source) || st.DaemonID != r.DaemonID || st.AccountID != r.Account || st.RelayURL != r.Relay {
		return errors.New("unexpected restored instance")
	}
	if !r.Plan.Live() {
		return nil
	}
	if !sm.RecoveredUpdate(r.Plan) {
		return errors.New("session recovery incomplete")
	}
	return save(filepath.Join(r.dir(base), "recovered.json"), recovery{Token: st.RuntimeInstanceToken, Challenge: r.Challenge}, 0600)
}

func RecoveryStatus(id, target string, sm *session.SessionManager) *session.RecoveryReport {
	if !validID(id) || !validTag(target) {
		return nil
	}
	r, err := journal(filepath.Dir(gatePath()), id)
	if err != nil || r.Target != target || !r.Plan.Live() ||
		!(r.Phase == "switching" && r.Detail == "candidate_start_requested" || r.Phase == "rolling_back" ||
			r.Phase == "needs_attention" && r.Detail == "restored_service_unhealthy") {
		return nil
	}
	st, err := daemon.ReadState()
	if err != nil || st.PID != os.Getpid() || st.RuntimeInstanceToken == r.InitialToken ||
		st.DaemonID != r.DaemonID || st.AccountID != r.Account || st.RelayURL != r.Relay {
		return nil
	}
	report := sm.UpdateRecovery(r.Plan)
	return &report
}
