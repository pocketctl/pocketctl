package usageanalytics

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
	_ "modernc.org/sqlite"
)

// A shard owns all UTC days of a stable subset of one session. Replacing
// the entire shard moves a revision across days/models in a single commit.
const MaxSnapshotBytes = 512 << 10
const ShardCount = 16

var ErrShardQuarantined = errors.New("daily usage shard quarantined")

type Daily struct {
	db      *sql.DB
	StoreID string
}

func OpenDaily(path string) (*Daily, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(abs, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	created := err == nil
	if created {
		if err = f.Close(); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	db, err := sql.Open("sqlite", u.String()+"?mode=rw&_pragma=busy_timeout(1000)&_pragma=synchronous(FULL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	d := &Daily{db: db}
	// No recovery by truncation. A missing database receives a distinct ID;
	// Relay refuses to replace a previously enrolled source with that baseline.
	if created {
		_, err = db.Exec(`BEGIN;
	CREATE TABLE identity(id INTEGER PRIMARY KEY CHECK(id=1),store TEXT NOT NULL);
	CREATE TABLE objects(session TEXT,shard INTEGER,key TEXT,body BLOB NOT NULL,
	  PRIMARY KEY(session,shard,key)) WITHOUT ROWID;
	CREATE TABLE shards(session TEXT,shard INTEGER,revision INTEGER NOT NULL,
	  generation INTEGER NOT NULL,seq INTEGER NOT NULL,cutoff TEXT NOT NULL,
	  due INTEGER,digest TEXT,acked INTEGER NOT NULL DEFAULT 0,conflict INTEGER NOT NULL DEFAULT 0,
	  PRIMARY KEY(session,shard)) WITHOUT ROWID;
	CREATE INDEX pending ON shards(due) WHERE due IS NOT NULL;
	INSERT INTO identity VALUES(1,?);
	COMMIT;`, uuid.NewString())
	} else {
		// Never fill in missing tables under a previously enrolled identity.
		// Constant-time catalog checks keep startup independent of history.
		var count int
		err = db.QueryRow("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('identity','objects','shards')").Scan(&count)
		if err == nil && count != 3 {
			err = errors.New("incomplete daily usage schema")
		}
	}
	if err == nil {
		err = db.QueryRow("SELECT store FROM identity WHERE id=1").Scan(&d.StoreID)
	}
	if err == nil {
		err = uuid.Validate(d.StoreID)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return d, nil
}
func (d *Daily) Close() error { return d.db.Close() }

type Dimension struct {
	Day       string `json:"day"`
	Kind      string `json:"kind"`
	Runtime   string `json:"runtime"`
	Model     string `json:"model,omitempty"`
	Quality   string `json:"quality,omitempty"`
	Tool      string `json:"tool,omitempty"`
	Class     string `json:"class,omitempty"`
	Server    string `json:"server,omitempty"`
	SkillKey  string `json:"skill_key,omitempty"`
	SkillName string `json:"skill_name,omitempty"`
}
type Cell struct {
	Dimension
	Input          int64    `json:"input,string"`
	Output         int64    `json:"output,string"`
	Read           int64    `json:"read,string"`
	Create         int64    `json:"create,string"`
	Total          int64    `json:"total,string"`
	MissingRequest bool     `json:"missing_request,omitempty"`
	Requests       []string `json:"requests,omitempty"`
	Success        int64    `json:"success"`
	Failure        int64    `json:"failure"`
	Unknown        int64    `json:"unknown"`
	Executions     int64    `json:"executions"`
}
type Snapshot struct {
	Version    int    `json:"version"`
	Session    string `json:"session"`
	Shard      int    `json:"shard"`
	Revision   int64  `json:"revision"`
	Generation int64  `json:"generation"`
	Seq        int64  `json:"seq"`
	Cutoff     string `json:"cutoff"`
	Cells      []Cell `json:"cells"`
}

// Local object state contains only counters and typed evidence. Never persist
// the event body, tool arguments or output. Starts and outcomes are ordered
// independently, including a result arriving before its matching start.
type object struct {
	Dimension
	Usage          protocol.ContextUsage
	Request, Mode  string
	Revision       int64
	Outcome        string
	ResultRevision int64
	Started        bool
}

func hash(value string) string { h := sha256.Sum256([]byte(value)); return hex.EncodeToString(h[:]) }
func occurredDay(raw string) string {
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || t.Year() < 2000 || t.After(time.Now().Add(5*time.Minute)) {
		return ""
	}
	return t.UTC().Format(time.DateOnly)
}
func stableJSONL(id string) bool {
	fields := strings.Split(id, ":")
	if len(fields) != 4 || fields[0] != "jsonl" || fields[1] == "" {
		return false
	}
	_, lineErr := strconv.ParseUint(fields[2], 10, 64)
	_, indexErr := strconv.ParseUint(fields[3], 10, 64)
	return lineErr == nil && indexErr == nil
}
func evidence(e protocol.DaemonEvent) (string, object) {
	var v object
	if e.SessionID == "" || len(e.SessionID) > 64 || e.Collaboration != nil || e.TeamContext != nil || e.IsSubagent {
		return "", v
	}
	if m := e.UsageMeta; e.Type == "agent_text" && m != nil && m.Version == 1 && e.Usage != nil {
		// A parent/child association needs a second authorization proof. Leave
		// these on the existing Relay projection until that proof is available.
		if m.ParentSessionID != "" || m.ChildAgentID != "" || m.Revision < 0 || len(m.SourceUsageID) > 200 || len(m.RequestID) > 200 || len(m.Model) > 200 ||
			(m.Mode != "cumulative" && m.Mode != "delta") {
			return "", v
		}
		id := m.SourceUsageID
		v.Mode = m.Mode
		if id == "" {
			// Codex last_token_usage is an individual native record. Only a
			// stable record locator can identify the delta across restarts.
			if m.Provider != "codex" || !stableJSONL(e.EventID) || e.Usage.TotalTokens <= 0 {
				return "", v
			}
			id = e.EventID
			v.Mode = "delta"
		}
		u := *e.Usage
		for _, n := range []int{u.InputTokens, u.OutputTokens, u.CacheRead, u.CacheCreate, u.TotalTokens} {
			if n < 0 || int64(n) > math.MaxInt64/4 {
				return "", v
			}
		}
		v.Dimension = Dimension{Day: occurredDay(m.OccurredAt), Kind: "token", Runtime: m.AgentType, Model: m.Model, Quality: "normalized"}
		if v.Runtime == "" {
			v.Runtime = m.Provider
		}
		if v.Day == "" || v.Runtime == "" {
			return "", v
		}
		normalized, err := Normalize(u, m.InputSemantics)
		if err != nil {
			if m.InputSemantics != "unknown" || u.TotalTokens <= 0 {
				return "", v
			}
			normalized = protocol.ContextUsage{TotalTokens: u.TotalTokens}
			v.Quality = "reported_only"
		} else if u.TotalTokens > 0 && u.TotalTokens != normalized.TotalTokens {
			return "", v
		}
		if m.RequestID != "" && v.Quality == "normalized" {
			v.Request = hash(m.RequestID)
		}
		v.Usage = normalized
		v.Revision = m.Revision
		return hash("token\x00" + id), v
	}
	if m := e.CallMeta; (e.Type == "tool_call" || e.Type == "tool_result") && m != nil && m.Version == 1 && m.InvocationID != "" && len(m.InvocationID) <= 200 && m.Revision >= 0 {
		v.Dimension = Dimension{Day: occurredDay(m.OccurredAt), Kind: "tool", Runtime: e.Agent, Class: "unknown"}
		if v.Day == "" {
			return "", v
		}
		if v.Runtime == "" {
			v.Runtime = "unknown"
		}
		v.Revision, v.ResultRevision = -1, -1
		if e.Type == "tool_call" {
			v.Started = true
			v.Revision = m.Revision
			v.Tool = m.ToolName
			if m.ToolKind == "mcp" && m.MCPServer != "" {
				v.Class, v.Server = "mcp", m.MCPServer
			}
			if m.ToolKind == "builtin" {
				v.Class = "builtin"
			}
			if m.EvidenceKind == "native_skill_execution" && m.SkillKey != "" && m.SkillName != "" {
				v.SkillKey, v.SkillName = m.SkillKey, m.SkillName
			}
		} else {
			v.ResultRevision = m.Revision
			v.Outcome = m.Outcome
		}
		return hash("tool\x00" + v.Runtime + "\x00" + m.InvocationID), v
	}
	return "", v
}
func mergeObject(old, next object) (object, bool) {
	if next.Kind == "token" {
		if old.Mode != next.Mode {
			return old, true
		}
		if next.Revision < old.Revision {
			return old, false
		}
		if next.Revision == old.Revision {
			return old, next != old
		}
		return next, false
	}
	if next.Started {
		if next.Revision < old.Revision {
			return old, false
		}
		if next.Revision == old.Revision {
			return old, next.Dimension != old.Dimension
		}
		next.ResultRevision, next.Outcome = old.ResultRevision, old.Outcome
		return next, false
	}
	if next.ResultRevision < old.ResultRevision {
		return old, false
	}
	if next.ResultRevision == old.ResultRevision {
		return old, next.Outcome != old.Outcome
	}
	if !old.Started {
		return next, false
	}
	old.ResultRevision, old.Outcome = next.ResultRevision, next.Outcome
	return old, false
}

// Record is called before trimming a contiguous durable ingress ACK. Duplicate
// replay after a crash changes neither counters nor the pending revision.
func (d *Daily) Record(generation int64, events []protocol.DaemonEvent) error {
	if len(events) == 0 {
		return nil
	}
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, e := range events {
		key, v := evidence(e)
		if key == "" {
			continue
		}
		if generation <= 0 || e.Seq <= 0 {
			return errors.New("missing durable receipt")
		}
		bucket, _ := strconv.ParseUint(key[:2], 16, 8)
		shard := int(bucket) % ShardCount
		var raw []byte
		err = tx.QueryRow("SELECT body FROM objects WHERE session=? AND shard=? AND key=?", e.SessionID, shard, key).Scan(&raw)
		if err == nil {
			var old object
			if err = json.Unmarshal(raw, &old); err != nil {
				return err
			}
			var conflict bool
			v, conflict = mergeObject(old, v)
			if conflict {
				if _, err = tx.Exec("UPDATE shards SET conflict=1,due=NULL WHERE session=? AND shard=?", e.SessionID, shard); err != nil {
					return err
				}
				continue
			}
			if v == old {
				continue
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		body, err := json.Marshal(v)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT OR REPLACE INTO objects VALUES(?,?,?,?)", e.SessionID, shard, key, body); err != nil {
			return err
		}
		now := time.Now().UTC()
		if _, err = tx.Exec(`INSERT INTO shards(session,shard,revision,generation,seq,cutoff,due)
		 VALUES(?,?,1,?,?,?,?) ON CONFLICT(session,shard) DO UPDATE SET
		 revision=revision+1,generation=excluded.generation,seq=excluded.seq,cutoff=excluded.cutoff,
		 due=CASE WHEN conflict=0 THEN COALESCE(due,excluded.due) END,digest=NULL`,
			e.SessionID, shard, generation, e.Seq, now.Format(time.RFC3339Nano), now.UnixMilli()); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (c *Cell) add(v object) error {
	if v.Kind == "token" {
		if c.Total > math.MaxInt64-int64(v.Usage.TotalTokens) {
			return errors.New("token sum out of range")
		}
		c.Total += int64(v.Usage.TotalTokens)
		c.Input += int64(v.Usage.InputTokens)
		c.Output += int64(v.Usage.OutputTokens)
		c.Read += int64(v.Usage.CacheRead)
		c.Create += int64(v.Usage.CacheCreate)
		if v.Request != "" {
			c.Requests = append(c.Requests, v.Request)
		} else {
			c.MissingRequest = true
		}
	} else if !v.Started {
		c.Unknown++
	} else {
		switch v.Outcome {
		case "success":
			c.Success++
		case "failure":
			c.Failure++
		default:
			c.Unknown++
		}
	}
	return nil
}
func collect(tx *sql.Tx, s *Snapshot) error {
	rows, err := tx.Query("SELECT body FROM objects WHERE session=? AND shard=? ORDER BY key", s.Session, s.Shard)
	if err != nil {
		return err
	}
	defer rows.Close()
	index := map[Dimension]int{}
	cell := func(k Dimension) *Cell {
		i, ok := index[k]
		if !ok {
			i = len(s.Cells)
			index[k] = i
			s.Cells = append(s.Cells, Cell{Dimension: k})
		}
		return &s.Cells[i]
	}
	for rows.Next() {
		var raw []byte
		var v object
		if err = rows.Scan(&raw); err != nil {
			return err
		}
		if err = json.Unmarshal(raw, &v); err != nil {
			return err
		}
		k := v.Dimension
		k.SkillKey, k.SkillName = "", ""
		if err = cell(k).add(v); err != nil {
			return err
		}
		if v.SkillKey != "" {
			cell(Dimension{Kind: "skill", Day: v.Day, Runtime: v.Runtime, SkillName: v.SkillName, SkillKey: v.SkillKey}).Executions++
		}
	}
	for i := range s.Cells {
		ids := s.Cells[i].Requests
		sort.Strings(ids)
		n := 0
		for _, id := range ids {
			if n == 0 || id != ids[n-1] {
				ids[n] = id
				n++
			}
		}
		s.Cells[i].Requests = ids[:n]
	}
	return rows.Err()
}

// Next only visits one due shard. A failed or interrupted send is retried from
// the same immutable evidence, or superseded by a newer complete replacement.
func (d *Daily) Next(now time.Time) ([]byte, string, error) {
	tx, err := d.db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer tx.Rollback()
	s := Snapshot{Version: 1}
	err = tx.QueryRow(`SELECT session,shard,revision,generation,seq,cutoff FROM shards
	 WHERE due<=? ORDER BY due LIMIT 1`, now.UnixMilli()).Scan(&s.Session, &s.Shard, &s.Revision, &s.Generation, &s.Seq, &s.Cutoff)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	quarantine := func(cause error) ([]byte, string, error) {
		// Keep all evidence and its last acknowledged revision. An unreadable
		// head must not repeatedly win the due index and starve healthy sessions.
		if _, e := tx.Exec("UPDATE shards SET conflict=1,due=NULL WHERE session=? AND shard=?", s.Session, s.Shard); e != nil {
			return nil, "", e
		}
		if e := tx.Commit(); e != nil {
			return nil, "", e
		}
		return nil, "", fmt.Errorf("%w: %v", ErrShardQuarantined, cause)
	}
	if err = collect(tx, &s); err != nil {
		return quarantine(err)
	}
	raw, err := json.Marshal(s)
	if err != nil {
		return nil, "", err
	}
	if len(raw) > MaxSnapshotBytes || len(s.Cells) == 0 {
		return quarantine(fmt.Errorf("invalid usage snapshot size %d", len(raw)))
	}
	digest := hash(string(raw))
	if _, err = tx.Exec("UPDATE shards SET digest=?,due=? WHERE session=? AND shard=?", digest, now.Add(15*time.Second).UnixMilli(), s.Session, s.Shard); err != nil {
		return nil, "", err
	}
	if err = tx.Commit(); err != nil {
		return nil, "", err
	}
	return raw, digest, nil
}
func (d *Daily) Ack(session string, shard int, revision int64, digest string) error {
	_, err := d.db.Exec("UPDATE shards SET due=NULL,acked=revision WHERE session=? AND shard=? AND revision=? AND digest=? AND conflict=0", session, shard, revision, digest)
	return err
}
