"""Exercise normal RFB input on a private CI display and observe the X server."""
import ctypes as C
import os
import socket
import struct

SHIFT_LEFT = 0xFFE1
BASELINE = (17, 19, False, False)
ATTEMPT = (143, 157, True, True)


def bind(library, name, result, *args):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = args
    return function


class Display:
    def __init__(self):
        xlib = C.CDLL("libX11.so.6")
        xtest = C.CDLL("libXtst.so.6")
        pointer, integer, window = C.c_void_p, C.c_int, C.c_ulong
        open_display = bind(xlib, "XOpenDisplay", pointer, C.c_char_p)
        root_window = bind(xlib, "XDefaultRootWindow", window, pointer)
        keycode = bind(xlib, "XKeysymToKeycode", C.c_ubyte, pointer, window)
        self.close_display = bind(xlib, "XCloseDisplay", integer, pointer)
        self.sync = bind(xlib, "XSync", integer, pointer, integer)
        self.keys = bind(xlib, "XQueryKeymap", integer, pointer, C.POINTER(C.c_ubyte))
        self.pointer = bind(xlib, "XQueryPointer", integer, pointer, window,
                            C.POINTER(window), C.POINTER(window), C.POINTER(integer),
                            C.POINTER(integer), C.POINTER(integer), C.POINTER(integer),
                            C.POINTER(C.c_uint))
        self.motion = bind(xtest, "XTestFakeMotionEvent", integer, pointer,
                           integer, integer, integer, window)
        self.key = bind(xtest, "XTestFakeKeyEvent", integer, pointer, C.c_uint,
                        integer, window)
        self.button = bind(xtest, "XTestFakeButtonEvent", integer, pointer, C.c_uint,
                           integer, window)
        self.handle = open_display(os.environ.get("DISPLAY", ":99").encode())
        assert self.handle, "Cannot observe X display"
        self.root = root_window(self.handle)
        self.shift = keycode(self.handle, SHIFT_LEFT)
        assert self.shift, "X display has no Shift_L key"

    def set_state(self, state):
        x, y, shift, clicked = state
        assert self.motion(self.handle, -1, x, y, 0), "Cannot move pointer using XTest"
        assert self.key(self.handle, self.shift, shift, 0), "Cannot set Shift using XTest"
        assert self.button(self.handle, 1, clicked, 0), "Cannot set Button1 using XTest"
        self.sync(self.handle, False)

    def state(self):
        root, child = C.c_ulong(), C.c_ulong()
        x, y, local_x, local_y = (C.c_int() for _ in range(4))
        mask = C.c_uint()
        assert self.pointer(self.handle, self.root, C.byref(root), C.byref(child),
                            C.byref(x), C.byref(y), C.byref(local_x), C.byref(local_y),
                            C.byref(mask)), "Cannot query X pointer"
        keys = (C.c_ubyte * 32)()
        self.keys(self.handle, keys)
        shift = bool(keys[self.shift // 8] & (1 << (self.shift % 8)))
        clicked = bool(mask.value & (1 << 8))
        return x.value, y.value, shift, clicked


def receive(reader, size):
    data = reader.read(size)
    assert data is not None and len(data) == size, "Truncated RFB response"
    return data


def assert_viewer_input_ignored(display):
    port = int(os.environ.get("PREVIEW_RFB_PORT", "5900"))
    with socket.create_connection(("127.0.0.1", port), timeout=5) as connection:
        with connection.makefile("rb") as reader:
            assert receive(reader, 12) == b"RFB 003.008\n", "Expected RFB 3.8 viewer protocol"
            connection.sendall(b"RFB 003.008\n")
            assert b"\x01" in receive(reader, receive(reader, 1)[0]), "Expected private no-password fixture"
            connection.sendall(b"\x01")
            assert receive(reader, 4) == b"\x00" * 4, "RFB viewer authentication failed"
            connection.sendall(b"\x01")
            width, height, bits_per_pixel, name_size = struct.unpack("!HHB15xI", receive(reader, 24))
            assert bits_per_pixel in (8, 16, 32), "Unexpected RFB pixel size"
            assert width > ATTEMPT[0] and height > ATTEMPT[1], "Pointer must stay in display bounds"
            assert name_size <= 4096, "Unexpected RFB desktop name length"
            receive(reader, name_size)
            # The subsequent update is a positive synchronization point. The
            # server must have consumed these preceding input messages to reply.
            connection.sendall(
                struct.pack("!BBHi", 2, 0, 1, 0)
                + struct.pack("!BBHH", 5, 1, *ATTEMPT[:2])
                + struct.pack("!BBHI", 4, 1, 0, SHIFT_LEFT)
                + struct.pack("!BBHHHH", 3, 0, 0, 0, 1, 1)
            )
            message, rectangles = struct.unpack("!BxH", receive(reader, 4))
            assert message == 0 and 0 < rectangles <= 256, "Expected framebuffer rectangles"
            includes_requested_pixel = False
            for _ in range(rectangles):
                x, y, rect_w, rect_h, encoding = struct.unpack("!HHHHi", receive(reader, 12))
                assert encoding == 0 and rect_w > 0 and rect_h > 0, "Expected Raw RFB data"
                assert x + rect_w <= width and y + rect_h <= height, "RFB rectangle is out of bounds"
                includes_requested_pixel |= x == 0 and y == 0
                remaining = rect_w * rect_h * (bits_per_pixel // 8)
                while remaining:
                    chunk = min(remaining, 65536)
                    receive(reader, chunk)
                    remaining -= chunk
            assert includes_requested_pixel, "Framebuffer did not cover the requested pixel"
            # Keep the connection open so server disconnect cleanup cannot
            # release an accepted key or button before it is observed.
            assert display.state() == BASELINE, "VNC viewer changed pointer, Shift or Button1"


display = Display()
try:
    display.set_state(ATTEMPT)
    assert display.state() == ATTEMPT, "X observer must detect pointer and keyboard changes"
    display.set_state(BASELINE)
    assert display.state() == BASELINE, "Expected known starting pointer and keyboard state"
    assert_viewer_input_ignored(display)
    print("Read-only VNC served a framebuffer update without relaying key or mouse input")
finally:
    display.set_state(BASELINE)
    display.close_display(display.handle)
