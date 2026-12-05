"""Own one Linux PTY and relay base64 input and resize requests over stdin."""

import base64
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data):]


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    actual_rows, actual_cols = termios.tcgetwinsize(fd)
    return actual_cols, actual_rows


def relay(master):
    pending = b""
    with selectors.DefaultSelector() as selector:
        selector.register(0, selectors.EVENT_READ)
        selector.register(master, selectors.EVENT_READ)
        while True:
            for key, _ in selector.select():
                if key.fd == master:
                    try:
                        output = os.read(master, 65536)
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        return False
                    if not output:
                        return False
                    write_all(1, output)
                    continue

                chunk = os.read(0, 65536)
                if not chunk:
                    return True
                pending += chunk
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    frame = json.loads(line)
                    if frame["type"] == "input":
                        write_all(master, base64.b64decode(frame["data"], validate=True))
                    elif frame["type"] == "resize":
                        cols, rows = frame["cols"], frame["rows"]
                        if type(cols) is not int or type(rows) is not int or not (2 <= cols <= 500 and 2 <= rows <= 400):
                            raise ValueError("invalid terminal dimensions")
                        cols, rows = set_size(master, cols, rows)
                        receipt = {"type": "resized", "id": frame["id"], "cols": cols, "rows": rows}
                        write_all(2, (json.dumps(receipt) + "\n").encode())
                    else:
                        raise ValueError("unknown terminal frame")


def main(command):
    if not command:
        raise ValueError("a terminal command is required")
    child, master = pty.fork()
    if child == 0:
        set_size(0, 120, 40)
        os.execvp(command[0], command)

    disconnected = True
    try:
        disconnected = relay(master)
    finally:
        os.close(master)
        if disconnected:
            try:
                os.killpg(child, signal.SIGHUP)
            except ProcessLookupError:
                pass
        _, status = os.waitpid(child, 0)
    code = os.waitstatus_to_exitcode(status)
    return 128 - code if code < 0 else code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
