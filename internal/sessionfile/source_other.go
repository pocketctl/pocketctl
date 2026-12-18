//go:build !darwin && !linux

package sessionfile

import "time"

const supportedOS = false

func readSource(record, int, time.Time, bool) ([]byte, string) { return nil, "unsupported" }
