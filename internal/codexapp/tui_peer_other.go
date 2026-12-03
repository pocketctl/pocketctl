//go:build !darwin && !linux

package codexapp

import "net"

func tuiPeerPID(net.Conn) int { return 0 }
