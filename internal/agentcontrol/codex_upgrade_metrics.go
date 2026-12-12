package agentcontrol

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	_ "modernc.org/sqlite"
)

// Device-local observations. Each operation has one row even if an IPC reply
// is lost. The daemon knows the selected release; a launcher alone cannot
// infer it from the binary path or from the contents of a transport error.
type CodexLaunchObservation struct {
	Intent, Stage, Outcome            string
	Target, Selected, DaemonVersion   string
	ActiveVersions, ActiveGenerations int
	Exposed, OccupancyUnknown         bool
}

const (
	CodexStageLauncher  = "launcher"
	CodexStageAdmission = "admission"
	CodexStageResolve   = "resolve"
	CodexStagePrepare   = "prepare"
	CodexStageProbe     = "probe"
	CodexStageAcquire   = "acquire"

	CodexNoConnection      = "no_connection"
	CodexUnconfirmed       = "unconfirmed"
	CodexTargetSelected    = "target_selected"
	CodexOtherSelected     = "other_selected"
	CodexUnknownSelected   = "version_unknown"
	CodexClientUnavailable = "old_client_unavailable"
	CodexAcquireFailed     = "failed"
	CodexNativeFallback    = "native_fallback"
)

const codexImpactWindow = 30 * 24 * time.Hour

var numericRelease = regexp.MustCompile(`^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-(alpha|beta|rc)(\.[0-9]{1,6})?)?$`)

func metricVersion(value string) string {
	if numericRelease.MatchString(value) {
		return value
	}
	return ""
}

func (o CodexLaunchObservation) valid() bool {
	switch o.Intent {
	case IntentNew, IntentResume, IntentContinue:
	default:
		return false
	}
	switch o.Stage {
	case CodexStageLauncher:
		return o.Outcome == CodexNoConnection || o.Outcome == CodexUnconfirmed
	case CodexStageAdmission, CodexStageResolve, CodexStagePrepare, CodexStageProbe, CodexStageAcquire:
		switch o.Outcome {
		case CodexTargetSelected, CodexOtherSelected, CodexUnknownSelected, CodexClientUnavailable, CodexAcquireFailed, CodexNativeFallback:
			return true
		}
	}
	return false
}

func openCodexImpactDB(create bool) (*sql.DB, error) {
	dir, err := config.ConfigDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "codex-launch-observations.sqlite")
	if create {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err == nil {
			err = f.Close()
		}
		if err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("invalid Codex launch observations file")
	}
	query := url.Values{"_pragma": {"busy_timeout(200)"}}
	if !create {
		query.Set("mode", "ro")
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: filepath.ToSlash(path), RawQuery: query.Encode()}).String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if create {
		_, err = db.Exec(`CREATE TABLE IF NOT EXISTS launches (
			op BLOB PRIMARY KEY, at INTEGER NOT NULL, intent TEXT NOT NULL,
			stage TEXT NOT NULL, outcome TEXT NOT NULL, target TEXT NOT NULL, selected TEXT NOT NULL,
			active_versions INTEGER NOT NULL, active_generations INTEGER NOT NULL, exposed INTEGER NOT NULL, daemon_version TEXT NOT NULL
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS launches_at ON launches(at)`)
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	return db, nil
}

func RecordCodexLaunch(operationID string, o CodexLaunchObservation) error {
	return recordCodexLaunchAt(operationID, o, time.Now())
}

func recordCodexLaunchAt(operationID string, o CodexLaunchObservation, at time.Time) error {
	if operationID == "" || len(operationID) > maxIDLength || !o.valid() || o.ActiveGenerations < 0 || o.ActiveVersions < 0 || o.ActiveVersions > o.ActiveGenerations {
		return errors.New("invalid Codex launch observation")
	}
	o.Target, o.Selected, o.DaemonVersion = metricVersion(o.Target), metricVersion(o.Selected), metricVersion(o.DaemonVersion)
	// -1 distinguishes unknown occupancy from a measured empty Home.
	if o.OccupancyUnknown || o.Stage == CodexStageLauncher || o.Stage == CodexStageAdmission {
		o.ActiveGenerations, o.ActiveVersions = -1, -1
	}
	if o.Exposed && (o.ActiveVersions < 2 || o.Target == "") {
		o.Exposed = false
	}
	if o.Outcome == CodexTargetSelected || o.Outcome == CodexOtherSelected {
		switch {
		case o.Target == "" || o.Selected == "":
			o.Outcome = CodexUnknownSelected
		case o.Target == o.Selected:
			o.Outcome = CodexTargetSelected
		default:
			o.Outcome = CodexOtherSelected
		}
	}
	db, err := openCodexImpactDB(true)
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM launches WHERE at <= ?", at.Add(-codexImpactWindow).Unix()); err != nil {
		return err
	}
	key := sha256.Sum256([]byte(operationID))
	_, err = tx.Exec(`INSERT INTO launches(op,at,intent,stage,outcome,target,selected,active_versions,active_generations,exposed,daemon_version)
		VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(op) DO UPDATE SET
		stage=excluded.stage,outcome=excluded.outcome,target=excluded.target,selected=excluded.selected,
		active_versions=excluded.active_versions,active_generations=excluded.active_generations,exposed=excluded.exposed,daemon_version=excluded.daemon_version
		WHERE launches.stage='launcher' AND (excluded.stage!='launcher' OR excluded.outcome='no_connection')`,
		key[:], at.Unix(), o.Intent, o.Stage, o.Outcome, o.Target, o.Selected, o.ActiveVersions, o.ActiveGenerations, o.Exposed, o.DaemonVersion)
	if err != nil {
		return err
	}
	return tx.Commit()
}

// Each nonzero count contributes at most one device to its cohort. User
// attribution and unobserved devices are unavailable from a local file.
// DaemonVersionCounts is a display string of ordered version/count pairs.
// Launcher-only observations and unrecognized versions appear as "?".
type CodexLaunchReport struct {
	DaemonVersionCounts string
	Requests            int
	NoConnection        int
	Unconfirmed         int
	UnknownExposure     int
	Exposed             int
	TargetSelected      int
	OtherSelected       int
	OldClientFailed     int
	ExposedFailed       int
}

func LoadCodexLaunchReport() (*CodexLaunchReport, error) {
	return loadCodexLaunchReportAt(time.Now())
}

func loadCodexLaunchReportAt(at time.Time) (*CodexLaunchReport, error) {
	db, err := openCodexImpactDB(false)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer db.Close()
	var r CodexLaunchReport
	err = db.QueryRow(`WITH recent AS (SELECT * FROM launches WHERE intent='new' AND at>? AND at<=?)
		SELECT count(*),count(*) FILTER(WHERE outcome='no_connection'),count(*) FILTER(WHERE outcome IN ('unconfirmed','version_unknown')),
		count(*) FILTER(WHERE active_versions<0 OR target=''), count(*) FILTER(WHERE exposed),count(*) FILTER(WHERE exposed AND outcome='target_selected'),
		count(*) FILTER(WHERE exposed AND outcome='other_selected'),count(*) FILTER(WHERE exposed AND outcome='old_client_unavailable'),
		count(*) FILTER(WHERE exposed AND outcome IN ('failed','old_client_unavailable','native_fallback')),
		coalesce((SELECT group_concat(label, ', ') FROM (
		  SELECT coalesce(nullif(daemon_version,''),'?') || ' (' || count(*) || ')' AS label
		  FROM recent GROUP BY daemon_version ORDER BY daemon_version
		)), '')
		FROM recent`, at.Add(-codexImpactWindow).Unix(), at.Unix()).
		Scan(&r.Requests, &r.NoConnection, &r.Unconfirmed, &r.UnknownExposure, &r.Exposed, &r.TargetSelected, &r.OtherSelected, &r.OldClientFailed, &r.ExposedFailed, &r.DaemonVersionCounts)
	if err != nil {
		return nil, fmt.Errorf("read Codex launch observations: %w", err)
	}
	return &r, nil
}
