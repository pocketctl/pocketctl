package session

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// ClaimPersonalCreate fences the native process launch even across daemon
// restarts. Relay owns the durable outcome and never needs the prompt here.
func (v *QuotaGrantValidator) ClaimPersonalCreate(id string, grant *protocol.QuotaGrant, now time.Time) (bool, error) {
	dir, err := config.ConfigDir()
	if err != nil {
		return false, err
	}
	return v.claimPersonalCreate(filepath.Join(dir, "create-grants"), id, grant, now)
}

func (v *QuotaGrantValidator) claimPersonalCreate(root, id string, grant *protocol.QuotaGrant, now time.Time) (bool, error) {
	duplicate, validationErr := v.Validate(id, grant, "create", now)
	if duplicate || grant == nil || id == "" || grant.Operation != "create" || grant.ReservationID == "" {
		return duplicate, validationErr
	}
	bucket := filepath.Join(root, time.UnixMilli(grant.ExpiresAt).UTC().Format(time.DateOnly))
	key := sha256.Sum256([]byte(grant.ReservationID + "\x00" + id))
	path := filepath.Join(bucket, fmt.Sprintf("%x", key))
	if validationErr != nil {
		// An expired redelivery must not replace the original outcome.
		if _, err := os.Stat(path); err == nil {
			return true, nil
		}
		return false, validationErr
	}
	if err := os.MkdirAll(bucket, 0700); err != nil {
		return false, err
	}
	marker, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if err := marker.Close(); err != nil {
		return false, err
	}
	// Only a handful of UTC day buckets exist. An expired grant can never
	// authorize a new execution, so its local marker can now be reclaimed.
	today := now.UTC().Format(time.DateOnly)
	days, _ := os.ReadDir(root)
	for _, day := range days {
		if day.IsDir() && day.Name() < today {
			if _, err := time.Parse(time.DateOnly, day.Name()); err == nil {
				_ = os.RemoveAll(filepath.Join(root, day.Name()))
			}
		}
	}
	return false, nil
}
