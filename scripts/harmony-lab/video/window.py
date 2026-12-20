"""Enumerate mapped client drawables on the private Xvfb display, never the root."""
import ctypes as c
import os
import sys

Int, Long, Ptr, UInt = c.c_int, c.c_ulong, c.c_void_p, c.c_uint


class Attributes(c.Structure):
    _fields_ = [
        ("x", Int), ("y", Int), ("width", Int), ("height", Int), ("border", Int), ("depth", Int),
        ("visual", Ptr), ("root", Long), ("kind", Int), ("gravities", Int * 3), ("planes", Long),
        ("pixel", Long), ("save", Int), ("map", Long), ("installed", Int), ("state", Int),
        ("events", c.c_long * 3), ("override", Int), ("screen", Ptr)
    ]


def viewports():
    from worker import BIN
    lib = c.CDLL("libX11.so.6")

    def api(name, result, *args):
        f = getattr(lib, name)
        f.argtypes, f.restype = list(args), result
        return f

    tree = api("XQueryTree", Int, Ptr, Long, Ptr, Ptr, Ptr, Ptr)
    attrs = api("XGetWindowAttributes", Int, Ptr, Long, Ptr)
    prop = api("XGetWindowProperty", Int, Ptr, Long, Long, c.c_long, c.c_long, Int,
               Long, Ptr, Ptr, Ptr, Ptr, Ptr)
    release = api("XFree", Int, Ptr)
    dp = api("XOpenDisplay", Ptr, Ptr)(None)
    if not dp:
        raise RuntimeError("no virtual display")
    found = []

    def emulator(w, inherited):
        kind, fmt, count, extra, value = Long(), Int(), Long(), Long(), Ptr()
        status = prop(dp, w, atom, 0, 1, 0, 6, c.byref(kind), c.byref(fmt),
                      c.byref(count), c.byref(extra), c.byref(value))
        try:
            if status:
                return False
            if not kind.value:
                return inherited
            if kind.value != 6 or fmt.value != 32 or count.value != 1 or extra.value or not value.value:
                return False
            pid = c.cast(value, c.POINTER(Long))[0]
            return os.readlink(f"/proc/{pid}/exe") == BIN
        except OSError:
            return False
        finally:
            if value.value:
                release(value)

    def walk(parent, depth=0, owner=False):
        root, ancestor, children, n = Long(), Long(), c.POINTER(Long)(), UInt()
        if depth > 7 or not tree(dp, parent, c.byref(root), c.byref(ancestor),
                                 c.byref(children), c.byref(n)):
            return
        try:
            for i in range(min(n.value, 128)):
                w, a = children[i], Attributes()
                if not attrs(dp, w, c.byref(a)) or a.state != 2:
                    continue
                owned = emulator(w, owner)
                walk(w, depth + 1, owned)
                if a.width >= 100 and a.height >= 250:
                    print("CALIBRATE", depth, a.x, a.y, a.width, a.height, a.depth, int(owned), file=sys.stderr)
                if owned and a.depth in (24, 32) and a.width >= 200 and a.height >= 433:
                    found.append((w, a.width, a.height))
        finally:
            if children:
                release(children)

    try:
        atom = api("XInternAtom", Long, Ptr, c.c_char_p, Int)(dp, b"_NET_WM_PID", 1)
        print("CALIBRATE", int(bool(atom)), file=sys.stderr)
        if atom:
            walk(api("XDefaultRootWindow", Long, Ptr)(dp))
        return found
    finally:
        api("XCloseDisplay", Int, Ptr)(dp)
