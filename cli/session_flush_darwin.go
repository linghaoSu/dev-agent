package main

import "golang.org/x/sys/unix"

// Darwin sys/fcntl.h defines FREAD as 0x0001; x/sys does not export that flag.
func flushSessionInput(fd int) error { return unix.IoctlSetPointerInt(fd, unix.TIOCFLUSH, 0x0001) }
