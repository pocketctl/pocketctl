package ws

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/usageanalytics"
)

func (c *Client) initUsageSync() {
	if os.Getenv("POCKETCTL_USAGE_SYNC_SHADOW") != "1" {
		return
	}
	if _, err := os.Lstat(c.spool.path + ".usage.quarantine"); !os.IsNotExist(err) {
		c.logger.Warn("daily shadow disabled; local quarantine requires reconciliation")
		return
	}
	daily, err := usageanalytics.OpenDaily(c.spool.path + ".usage.sqlite")
	if err != nil {
		c.stopUsageLocked(0, err)
		return
	}
	c.spool.daily = daily
}

func (c *Client) usageAvailable() bool {
	return c.spool != nil && c.spool.daily != nil && !c.spool.usageStopped.Load()
}

func hasUsageMetadata(frame bufferedEvent) bool {
	return bytes.Contains(frame.data, []byte(`"usage_meta":`)) || bytes.Contains(frame.data, []byte(`"call_meta":`))
}

// The marker survives restarts independently of SQLite and the event spool.
// Preserve the failed ACK batch's accounting inputs and receipt coordinates,
// excluding dialogue, tool input and output. Never automatically replay it.
func (c *Client) stopUsageLocked(upto int64, cause error) {
	c.usageEpoch = ""
	if c.spool.usageStopped.Swap(true) {
		return
	}
	c.logger.Error("daily shadow disabled; reconciliation required", "error", cause)
	f, err := os.OpenFile(c.spool.path+".usage.quarantine", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err == nil {
		enc := json.NewEncoder(f)
		err = enc.Encode(map[string]any{"generation": c.startedAt, "up_to_seq": upto})
		for _, frame := range c.outBuf {
			if err != nil || frame.seq > upto {
				break
			}
			if !hasUsageMetadata(frame) {
				continue
			}
			var input map[string]json.RawMessage
			evidence := map[string]any{"seq": frame.seq, "digest": sha256.Sum256(frame.data)}
			if json.Unmarshal(frame.data, &input) == nil {
				for _, k := range []string{"type", "session_id", "event_id", "agent", "usage", "usage_meta", "call_meta", "is_subagent"} {
					if v, ok := input[k]; ok {
						evidence[k] = v
					}
				}
			}
			err = enc.Encode(evidence)
		}
		if err == nil {
			err = f.Sync()
		}
		err = errors.Join(err, f.Close())
	}
	if err != nil {
		c.logger.Error("failed to persist daily quarantine; primary events already acknowledged by Relay", "error", err)
	}
}

func (c *Client) captureUsageLocked(upto int64) error {
	var events []protocol.DaemonEvent
	for _, frame := range c.outBuf {
		if frame.seq > upto {
			break
		}
		if !hasUsageMetadata(frame) {
			continue
		}
		var e protocol.DaemonEvent
		if err := json.Unmarshal(frame.data, &e); err != nil {
			return err
		}
		events = append(events, e)
	}
	return c.spool.daily.Record(c.startedAt, events)
}

func (c *Client) ackUsage(ack protocol.UsageSyncAck) {
	c.outMu.Lock()
	valid := c.usageEpoch != "" && c.usageEpoch == ack.Epoch
	c.outMu.Unlock()
	if valid {
		if err := c.spool.daily.Ack(ack.Session, ack.Shard, ack.Revision, ack.Digest); err != nil {
			c.outMu.Lock()
			c.stopUsageLocked(0, err)
			c.outMu.Unlock()
		}
	}
}

// Keep shadow frames out of event sequencing, billing and replay. Wait for
// normal replay completion before starting this low-rate, connection-local pump.
func (c *Client) usagePump(ctx context.Context, conn *websocket.Conn) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			c.outMu.Lock()
			epoch, blocked := c.usageEpoch, c.flowBackpressured
			c.outMu.Unlock()
			if epoch == "" || blocked {
				continue
			}
			raw, digest, err := c.spool.daily.Next(now)
			if err != nil {
				if errors.Is(err, usageanalytics.ErrShardQuarantined) {
					c.logger.Warn("daily usage shard quarantined", "error", err)
					continue
				}
				c.outMu.Lock()
				c.stopUsageLocked(0, err)
				c.outMu.Unlock()
				return
			}
			const size = 16384
			count := (len(raw) + size - 1) / size
			for i := 0; i < count; i++ {
				if !c.usageAvailable() {
					return
				}
				payload, err := json.Marshal(protocol.UsageSyncChunk{
					Type: "usage_sync_chunk", Epoch: epoch, Digest: digest, Count: count, Bytes: len(raw), Index: i,
					Data: raw[i*size : min(len(raw), (i+1)*size)],
				})
				if err != nil || c.writeMessageTo(ctx, conn, payload) != nil {
					return
				}
			}
		}
	}
}
