package agentcontrol

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
)

func TestCodexLaunchReportRollingDeviceCohort(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	now := time.Now().Truncate(time.Second)
	record := func(at time.Time, id, intent, stage, outcome string, exposed bool) {
		t.Helper()
		o := CodexLaunchObservation{Intent: intent, Stage: stage, Outcome: outcome, Exposed: exposed}
		if exposed {
			o.DaemonVersion = "0.5.34"
			o.Target = "0.177.0"
			switch outcome {
			case CodexTargetSelected:
				o.Selected = o.Target
			case CodexOtherSelected:
				o.Selected = "0.174.0"
			}
			o.ActiveVersions = 2
			o.ActiveGenerations = 2
		}
		if err := recordCodexLaunchAt(id, o, at); err != nil {
			t.Fatal(err)
		}
	}
	record(now.Add(-codexImpactWindow), "stale", IntentNew, CodexStageLauncher, CodexNoConnection, false)
	record(now, "disconnected", IntentNew, CodexStageLauncher, CodexNoConnection, false)
	record(now, "unknown IPC", IntentNew, CodexStageLauncher, CodexUnconfirmed, false)
	record(now, "lost reply", IntentNew, CodexStageLauncher, CodexUnconfirmed, false)
	record(now, "lost reply", IntentNew, CodexStageAcquire, CodexOtherSelected, true)
	record(now, "lost reply", IntentNew, CodexStageLauncher, CodexUnconfirmed, false)
	record(now, "failure", IntentNew, CodexStageAcquire, CodexClientUnavailable, true)
	record(now, "success", IntentNew, CodexStageAcquire, CodexTargetSelected, true)
	record(now, "not new", IntentResume, CodexStageAcquire, CodexTargetSelected, true)
	report, err := loadCodexLaunchReportAt(now)
	if err != nil || report == nil || *report != (CodexLaunchReport{DaemonVersionCounts: "? (2), 0.5.34 (3)", Requests: 5, NoConnection: 1, Unconfirmed: 1, UnknownExposure: 2, Exposed: 3, TargetSelected: 1, OtherSelected: 1, OldClientFailed: 1, ExposedFailed: 1}) {
		t.Fatalf("report %+v, err %v", report, err)
	}
}

func TestCodexLaunchObservationRejectsContent(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	const input = "/private/prompt-session-PRIVATE123"
	o := CodexLaunchObservation{Intent: IntentNew, Stage: CodexStageAcquire, Outcome: CodexAcquireFailed, Target: input, Selected: input, DaemonVersion: input}
	if err := RecordCodexLaunch(input, o); err != nil {
		t.Fatal(err)
	}
	o.Stage = input
	if err := RecordCodexLaunch(input, o); err == nil {
		t.Fatal("accepted unbounded stage")
	}
	o.Stage = CodexStageAcquire
	o.Outcome = input
	if err := RecordCodexLaunch(input, o); err == nil {
		t.Fatal("accepted unbounded outcome")
	}
	dir, err := config.ConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "codex-launch-observations.sqlite")
	b, err := os.ReadFile(path)
	if err != nil || bytes.Contains(b, []byte(input)) {
		t.Fatalf("leaked raw content or could not read file: %v", err)
	}
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatalf("unsafe observation file %v %v", info, err)
	}
}

func TestCodexLauncherRecordsMissingIPC(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	l := NewCodexLauncher()
	_, err := l.Acquire(context.Background(), AcquirePayload{OperationID: newOperationID(), Intent: IntentNew, CWD: t.TempDir()})
	if err == nil {
		t.Fatal("missing daemon answered")
	}
	report, err := LoadCodexLaunchReport()
	if err != nil || report == nil || report.Requests != 1 || report.NoConnection != 1 {
		t.Fatalf("report %+v, err %v", report, err)
	}
}
