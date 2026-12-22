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
from interact import accept, emit_phone_diag, receive

WIDTH, HEIGHT, LIMIT = 540, 1170, 524288
PERIOD = 1 / 12
MAX_AGE = 5.0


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


def gesture(line, phone, recent, seq, before=None, current=None):
    cmd = json.loads(line)
    if cmd == {"op": "stop"}:
        return False
    if cmd == {"op": "keyframe"}:
        return "keyframe"
    now = time.monotonic()
    matching = {n: at for n, at in recent.items() if now - at <= MAX_AGE}
    cmd_seq = cmd.get("seq") if isinstance(cmd, dict) else None
    if seq not in matching and cmd_seq not in matching:
        if not isinstance(cmd, dict) or cmd.get("op") not in ("tap", "swipe", "back", "longpress", "text", "key"):
            return accept(line, seq, phone, 0, matching, max_age=MAX_AGE)
        return None
    base_age = now - matching[seq] if seq in matching else MAX_AGE + 1
    return accept(line, seq, phone, base_age, matching, max_age=MAX_AGE)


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
    seq, serial, safe = 0, 0, 0
    end = time.monotonic() + 900
    check = None
    misses = 0
    need_restart = False
    due = time.monotonic()

    def flush_verified_fifo(now):
        nonlocal seq, recent
        while fifo:
            _, captured, identity, kind, raw = fifo.popleft()
            seq += 1
            recent = {n: t for n, t in recent.items() if now - t <= MAX_AGE}
            recent[seq] = captured
            print("VP8", seq, kind, identity, base64.b64encode(raw).decode("ascii"), flush=True)

    try:
        while time.monotonic() < end:
            line = receive(max(0, due - time.monotonic()))
            if line is not None:
                cmd = json.loads(line)
                if cmd == {"op": "stop"}:
                    return
                if cmd == {"op": "keyframe"}:
                    check = None
                    fifo.clear()
                    encoder.restart()
                    need_restart = False
                    due = time.monotonic()
                    continue
                pre_ok = (not check or check.result()) and visible()
                check = None
                if not pre_ok:
                    if fifo:
                        fifo.clear()
                        need_restart = True
                    recent.clear()
                    recovered = _wait_visible(visible, attempts=3, wait=0.25)
                    if recovered == "stop":
                        return
                    if not recovered:
                        emit_phone_diag(phone, "foreground lost before gesture")
                        _log_stderr("video exit: foreground lost before gesture")
                        return
                else:
                    # All frames in fifo were captured before pre_ok passed; emit them
                    # so VP8 delta reference state stays intact without restarting encoder.
                    flush_verified_fifo(time.monotonic())
                misses = 0
                is_relaunch = isinstance(cmd, dict) and cmd.get("op") == "key" and cmd.get("key") == "relaunch"
                is_home = isinstance(cmd, dict) and cmd.get("op") == "key" and cmd.get("key") == "home"
                result = gesture(line, phone, recent, seq)
                post_attempts = 15 if (is_relaunch or is_home) else 6
                post_ok = _wait_visible(visible, attempts=post_attempts, wait=miss_wait)
                if post_ok == "stop":
                    return
                if not post_ok:
                    emit_phone_diag(phone, "foreground lost after gesture")
                    _log_stderr("video exit: foreground lost after gesture")
                    return
                if is_relaunch or need_restart:
                    encoder.restart()
                    need_restart = False
                print("ACK" if result else "STALE", flush=True)
                due = time.monotonic()
                continue
            now = time.monotonic()
            due = max(now, due + PERIOD)
            if check and check.done():
                if not check.result():
                    if fifo:
                        fifo.clear()
                        need_restart = True
                    recent.clear()
                    check = None
                    misses += 1
                    if misses >= miss_limit:
                        emit_phone_diag(phone, f"foreground lost misses={misses}")
                        _log_stderr(f"video exit: foreground lost misses={misses}")
                        return
                    due = time.monotonic() + miss_wait
                    continue
                misses = 0
                safe, check = fence, None
            if fifo and (len(fifo) >= 16 or now - fifo[0][1] > 1.25):
                raise TimeoutError("foreground check lag")
            if need_restart and not fifo:
                encoder.restart()
                need_restart = False
            digest, kind, raw = encoder.read()
            serial += 1
            fifo.append((serial, now, digest, kind, raw))
            if not check:
                fence = serial
                check = pool.submit(visible)
            if fifo[0][0] > safe:
                continue
            _, captured, identity, kind, raw = fifo.popleft()
            seq += 1
            recent = {n: t for n, t in recent.items() if now - t <= MAX_AGE}
            recent[seq] = captured
            print("VP8", seq, kind, identity, base64.b64encode(raw).decode("ascii"), flush=True)
    except Exception as exc:
        emit_phone_diag(phone, str(exc))
        raise


def stream(phone, capture, verify):
    with ThreadPoolExecutor(max_workers=1) as target, ThreadPoolExecutor(max_workers=1) as focus:
        def visible():
            bound = target.submit(verify)
            ok = phone.foreground()
            return bound.result() and ok and phone.bounds == bounds

        bounds = phone.bounds
        if not bounds or _wait_visible(visible, attempts=4, wait=0.35) is not True:
            emit_phone_diag(phone, "initial foreground unavailable")
            _log_stderr("video exit: initial foreground unavailable")
            return
        # Give the emulator compositor time to present the first app surface.
        if receive(2) is not None or _wait_visible(visible, attempts=4, wait=0.35) is not True:
            emit_phone_diag(phone, "foreground unavailable after settle")
            _log_stderr("video exit: foreground unavailable after settle")
            return
        # One independent reference, not a screenshot loop. Never emit this PNG.
        reference = capture()
        if _wait_visible(visible, attempts=4, wait=0.35) is not True:
            emit_phone_diag(phone, "foreground unavailable after reference")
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
