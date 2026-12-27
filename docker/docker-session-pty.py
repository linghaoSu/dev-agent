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


def relay(master, control, requests, substrate_peer):
    peer_limit = 64 * 1024
    pending = b""
    peer_pending = b""
    peer_discarding = False
    with selectors.DefaultSelector() as selector:
        selector.register(0, selectors.EVENT_READ)
        selector.register(master, selectors.EVENT_READ)
        if control is not None:
            selector.register(control, selectors.EVENT_READ)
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

                if control is not None and key.fd == control:
                    receipt = os.read(control, 8192)
                    if not receipt:
                        selector.unregister(control)
                        continue
                    lines = (peer_pending + receipt).split(b"\n")
                    peer_pending = lines.pop()
                    if peer_discarding and lines:
                        lines.pop(0)
                        peer_discarding = False
                    for line in lines:
                        if len(line) <= peer_limit:
                            write_all(2, b"ci-agent-owned-codex " + line + b"\n")
                    if len(peer_pending) > peer_limit:
                        peer_pending = b""
                        peer_discarding = True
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
                        if substrate_peer:
                            write_all(2, (json.dumps({"type": "input-confirmed", "id": frame["id"]}) + "\n").encode())
                    elif frame["type"] == "resize":
                        cols, rows = frame["cols"], frame["rows"]
                        if type(cols) is not int or type(rows) is not int or not (2 <= cols <= 500 and 2 <= rows <= 400):
                            raise ValueError("invalid terminal dimensions")
                        cols, rows = set_size(master, cols, rows)
                        receipt = {"type": "resized", "id": frame["id"], "cols": cols, "rows": rows}
                        write_all(2, (json.dumps(receipt) + "\n").encode())
                    elif substrate_peer and requests is not None and frame["type"] == "read-activity":
                        request = str(frame["id"]).encode() + b"\n"
                        try:
                            os.write(requests, request)
                        except (BlockingIOError, BrokenPipeError):
                            pass
                    elif frame["type"] == "read-owned-codex-turn" and requests is not None:
                        request = json.dumps({"id": frame["id"], "turnId": frame["turnId"]}).encode() + b"\n"
                        if len(request) <= 256:
                            try:
                                os.write(requests, request)
                            except (BlockingIOError, BrokenPipeError):
                                pass  # Failure of an optional read must not stop the TUI.
                    else:
                        raise ValueError("unknown terminal frame")


def main(command):
    agy = command[:1] == ["--substrate-agy"]
    selection = command[:1] == ["--substrate-codex-peer-fd3"]
    substrate_peer = selection or command[:1] == ["--substrate-codex-peer"]
    if selection:
        # Preserve the anonymous runner socket only for the trusted peer exec.
        os.set_inheritable(3, False)
    owned_peer = command[:1] == ["--owned-codex-peer"] or substrate_peer
    if owned_peer or agy:
        command = command[1:]
    if not command:
        raise ValueError("a terminal command is required")
    control, publisher = os.pipe() if owned_peer else (None, None)
    reader, requests = os.pipe() if owned_peer else (None, None)
    ready_reader, ready_writer = os.pipe()
    child, master = pty.fork()
    if child == 0:
        os.close(ready_reader)
        if owned_peer:
            os.close(control)
            os.set_inheritable(publisher, True)
            control_env = "CI_AGENT_SUBSTRATE_PEER_CONTROL_FD" if substrate_peer else "CI_AGENT_DOCKER_PEER_CONTROL_FD"
            os.environ[control_env] = str(publisher)
            os.close(requests)
            os.set_inheritable(reader, True)
            request_env = "CI_AGENT_SUBSTRATE_PEER_REQUEST_FD" if substrate_peer else "CI_AGENT_DOCKER_PEER_REQUEST_FD"
            os.environ[request_env] = str(reader)
        if selection:
            os.set_inheritable(3, True)
        if set_size(0, 120, 40) != (120, 40):
            raise RuntimeError("Session PTY initial size was not confirmed")
        write_all(ready_writer, b"1")
        os.close(ready_writer)
        os.execvp(command[0], command)

    os.close(ready_writer)
    if selection:
        os.close(3)
    if owned_peer:
        os.close(publisher)
        os.close(reader)
        os.set_blocking(requests, False)
    disconnected = True
    try:
        # The child must finish setting its default before we can acknowledge
        # a browser resize. The first request may already be queued on stdin.
        with os.fdopen(ready_reader, "rb") as ready:
            if ready.read(1) != b"1":
                raise RuntimeError("Session PTY initialization failed")
        if substrate_peer or agy:
            write_all(2, b'{"type":"pty-ready"}\n')
        disconnected = relay(master, control, requests, substrate_peer or agy)
    finally:
        os.close(master)
        if owned_peer:
            os.close(control)
            os.close(requests)
        if disconnected:
            try:
                os.killpg(child, signal.SIGHUP)
            except ProcessLookupError:
                pass
        _, status = os.waitpid(child, 0)
    code = os.waitstatus_to_exitcode(status)
    if agy and disconnected and code == -signal.SIGHUP:
        return 0
    return 128 - code if code < 0 else code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
