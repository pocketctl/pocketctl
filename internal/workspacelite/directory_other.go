//go:build !unix

package workspacelite

import "os"

// The isolated query path is not enabled on unverified platforms.
func dirIdentity(os.FileInfo) string { return "" }
