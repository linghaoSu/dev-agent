package main

import "golang.org/x/sys/unix"

func flushSessionInput(fd int) error { return unix.IoctlSetInt(fd, unix.TCFLSH, unix.TCIFLUSH) }
