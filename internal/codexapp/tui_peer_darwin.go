package codexapp

import (
	"golang.org/x/sys/unix"
	"net"
)

func tuiPeerPID(c net.Conn) int {
	conn, ok := c.(*net.UnixConn)
	if !ok {
		return 0
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0
	}
	var pid int
	if raw.Control(func(fd uintptr) { pid, _ = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID) }) != nil {
		return 0
	}
	return pid
}
