"""One offline HarmonyOS session. The same verified boot, HAP and input contract as PNG."""
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import ctypes as c
import hashlib
import json
import sys
import time

sys.path[:0] = ["/appkit/video", "/appkit"]
from interact import accept, receive

WIDTH, HEIGHT, LIMIT = 540, 1170, 524288
PERIOD = 1 / 12
MAX_AGE = 2.1


class Encoder:
    def __init__(self, reference):
        from window import viewports
        lib = self.lib = c.CDLL("/appkit/video/capture.so")
        ptr, num = c.c_void_p, c.c_int
        lib.open_session.argtypes = [c.c_uint32, num, num, num, num]
        lib.open_session.restype = ptr
        lib.locate.argtypes = [c.c_uint32, num, num, c.c_char_p, c.c_size_t, c.POINTER(num)]
        lib.close_session.argtypes = [ptr]
        lib.close_session.restype = None
        lib.next_frame.argtypes = [ptr, num, ptr, num, ptr, c.POINTER(num)]
        self.plane = (c.c_ubyte * (WIDTH * HEIGHT * 4))()
        self.buf = (c.c_ubyte * LIMIT)()
        self.handle = None
        self.frames = 0
        for wid, width, height in viewports():
            area = (num * 4)()
            score = lib.locate(wid, width, height, reference, len(reference), area)
            print("CALIBRATE", score, *area, file=sys.stderr)
            if score < 80:
                continue
            rect = (wid, *area)
            h = lib.open_session(*rect)
            if h:
                self.rect, self.handle = rect, h
                return
        raise RuntimeError("cannot validate display against SDK")

    def close(self):
        if self.handle:
            self.lib.close_session(self.handle)
            self.handle = None

    def restart(self):
        # Invalidate all unpublished inter-frame dependencies after input.
        self.close()
        self.handle = self.lib.open_session(*self.rect)
        self.frames = 0
        if not self.handle:
            raise RuntimeError("display lost")

    def read(self):
        key = c.c_int()
        self.frames += 1
        n = self.lib.next_frame(self.handle, self.frames, self.buf, LIMIT, self.plane, c.byref(key))
        if not 0 < n <= LIMIT or (self.frames == 1 and not key.value):
            raise RuntimeError("encoder stopped")
        return hashlib.sha256(self.plane).hexdigest(), "K" if key.value else "D", c.string_at(self.buf, n)


def gesture(line, phone, recent, seq, before, current):
    if json.loads(line) == {"op": "stop"}:
        return False
    now = time.monotonic()
    matching = {n: at for n, at in recent.items() if now - at <= MAX_AGE}
    if before != current or seq not in matching:
        return None
    return accept(line, seq, phone, now - matching[seq], matching)


def _log_stderr(msg):
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def _wait_visible(visible, attempts=5, wait=0.35):
    if visible():
        return True
    for _ in range(attempts):
        line = receive(wait)
        if line is not None and json.loads(line) == {"op": "stop"}:
            return "stop"
        if visible():
            return True
    return False


def pump(phone, encoder, visible, pool, miss_limit=5, miss_wait=0.35):
    # Gate a small FIFO by *completed* post-capture checks. A check can only
    # release frames already captured when it began, never ones taken in flight.
    fifo, recent = deque(), {}
    seq, serial, safe, last = 0, 0, 0, None
    end = time.monotonic() + 900
    check = None
    misses = 0
    due = time.monotonic()
    while time.monotonic() < end:
        line = receive(max(0, due - time.monotonic()))
        if line is not None:
            if json.loads(line) == {"op": "stop"}:
                return
            pre_ok = (not check or check.result()) and visible()
            check = None
            if not pre_ok:
                fifo.clear()
                recent.clear()
                recovered = _wait_visible(visible, attempts=3, wait=0.25)
                if recovered == "stop":
                    return
                if not recovered:
                    _log_stderr("video exit: foreground lost before gesture")
                    return
            misses = 0
            digest, _, _ = encoder.read()
            result = gesture(line, phone, recent, seq, last, digest)
            recent.clear()
            fifo.clear()
            post_ok = _wait_visible(visible, attempts=6, wait=miss_wait)
            if post_ok == "stop":
                return
            if not post_ok:
                _log_stderr("video exit: foreground lost after gesture")
                return
            encoder.restart()
            print("ACK" if result else "STALE", flush=True)
            due = time.monotonic()
            continue
        now = time.monotonic()
        due = max(now, due + PERIOD)
        if check and check.done():
            if not check.result():
                fifo.clear()
                recent.clear()
                check = None
                misses += 1
                if misses >= miss_limit:
                    _log_stderr(f"video exit: foreground lost misses={misses}")
                    return
                due = time.monotonic() + miss_wait
                continue
            misses = 0
            safe, check = fence, None
        if fifo and (len(fifo) >= 16 or now - fifo[0][1] > 1.25):
            raise TimeoutError("foreground check lag")
        digest, kind, raw = encoder.read()
        serial += 1
        fifo.append((serial, now, digest, kind, raw))
        if digest != last:
            recent.clear()
        if not check:
            fence = serial
            check = pool.submit(visible)
        if fifo[0][0] > safe:
            continue
        _, captured, identity, kind, raw = fifo.popleft()
        if identity != last:
            recent.clear()
        last = identity
        seq += 1
        recent = {n: t for n, t in recent.items() if now - t <= MAX_AGE}
        if all(row[2] == identity for row in fifo):
            recent[seq] = captured
        print("VP8", seq, kind, identity, base64.b64encode(raw).decode("ascii"), flush=True)


def stream(phone, capture, verify):
    with ThreadPoolExecutor(max_workers=1) as target, ThreadPoolExecutor(max_workers=1) as focus:
        def visible():
            bound = target.submit(verify)
            ok = phone.foreground()
            return bound.result() and ok and phone.bounds == bounds

        bounds = phone.bounds
        if not bounds or _wait_visible(visible, attempts=4, wait=0.35) is not True:
            _log_stderr("video exit: initial foreground unavailable")
            return
        # Give the emulator compositor time to present the first app surface.
        if receive(2) is not None or _wait_visible(visible, attempts=4, wait=0.35) is not True:
            _log_stderr("video exit: foreground unavailable after settle")
            return
        # One independent reference, not a screenshot loop. Never emit this PNG.
        reference = capture()
        if _wait_visible(visible, attempts=4, wait=0.35) is not True:
            _log_stderr("video exit: foreground unavailable after reference")
            return
        encoder = Encoder(reference)
        del reference
        try:
            if _wait_visible(visible, attempts=4, wait=0.35) is True:
                pump(phone, encoder, visible, focus)
        finally:
            encoder.close()


def wake(command):
    # Only in a fresh, isolated HVD, after API 20 and exclusive binding checks.
    # No unlock/key entry or permissions. Discarded with the instance.
    from device_lab import harmony
    for args in [("timeout", "-o", "900000"), ("wakeup",)]:
        out = command("shell", "power-shell", *args)
        if harmony._FAIL.search(out):
            raise RuntimeError("cannot prepare virtual display")


if __name__ == "__main__":
    from worker import main
    main(stream, wake)
