"""Stdio-only worker for an already isolated single-app HarmonyOS emulator.

Everything except the bounded gesture stream belongs to the operator. This module
never selects a device, accepts paths from stdin, or opens a listening socket.
"""
from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import json
import os
import select
import sys
import time


def accept(line, seq, phone, age, matching=None):
    cmd = json.loads(line)
    if cmd == {"op": "stop"}:
        return False
    if not isinstance(cmd, dict) or set(cmd) != {"op", "seq", "points"}:
        raise ValueError("invalid event")
    op, coords = cmd["op"], cmd["points"]
    size = {"tap": 2, "swipe": 4, "back": 0}.get(op)
    if (type(cmd["seq"]) is not int or not isinstance(coords, list) or len(coords) != size
            or any(type(v) is not int or not 0 <= v < (720, 1560)[i % 2]
                   for i, v in enumerate(coords))):
        raise ValueError("invalid gesture")
    # Never retarget a gesture after a screen change. A newer capture can
    # overtake the input on the wire, but only byte-identical consecutive
    # captures since the last input can represent the same displayed state.
    if cmd["seq"] != seq and matching is not None and cmd["seq"] in matching:
        age = time.monotonic() - matching[cmd["seq"]]
    elif cmd["seq"] != seq:
        print("gesture rejected: changed frame", file=sys.stderr, flush=True)
        return None
    if seq < 1 or age > 7:
        print("gesture rejected: expired", file=sys.stderr, flush=True)
        return None
    if not phone.foreground():
        raise RuntimeError("not foreground")
    for i in range(0, len(coords), 2):
        x, y = coords[i:i+2]
        left, top, right, bottom = phone.bounds
        if not (left <= x < right and max(80, top) <= y < min(1490, bottom)):
            print("gesture rejected: window boundary", phone.bounds, file=sys.stderr, flush=True)
            return None
    if op == "tap":
        phone.tap(*coords)
    elif op == "swipe":
        phone.swipe(*coords)
    else:
        phone.back()
    return True


def receive(wait):
    if not select.select([0], [], [], wait)[0]:
        return None
    data = os.read(0, 513)
    if not data:
        return b'{"op":"stop"}'
    while not data.endswith(b"\n") and len(data) <= 512:
        if not select.select([0], [], [], 1)[0]:
            raise TimeoutError
        part = os.read(0, 513 - len(data))
        if not part:
            raise EOFError
        data += part
    if len(data) > 512 or data.count(b"\n") != 1:
        raise ValueError("malformed packet")
    return data


FOREGROUND_MISS_LIMIT = 4
FOREGROUND_MISS_WAIT = 0.35
CAPTURE_RETRY_LIMIT = 2


def interact(phone, capture, verify, miss_limit=FOREGROUND_MISS_LIMIT, miss_wait=FOREGROUND_MISS_WAIT):
    # Overlap independent KVM/target and app-window checks. Both checks still
    # bracket every capture; no screenshots or inputs run concurrently.
    with ThreadPoolExecutor(max_workers=1) as pool:
        return _interactive(phone, capture, verify, pool, miss_limit=miss_limit, miss_wait=miss_wait)


def _interactive(phone, capture, verify, pool, miss_limit=FOREGROUND_MISS_LIMIT, miss_wait=FOREGROUND_MISS_WAIT):
    def visible():
        target = pool.submit(verify)
        foreground = phone.foreground()
        if not target.result():
            raise RuntimeError("lost device")
        return foreground

    deadline = time.monotonic() + 900
    seq, published = 0, 0
    recent, digest = {}, None
    unchanged = 0
    misses = 0
    capture_errors = 0
    while time.monotonic() < deadline:
        cycle = time.monotonic()
        if not visible():
            misses += 1
            if misses >= miss_limit:
                print("interact exit: foreground lost before capture", file=sys.stderr, flush=True)
                return
            line = receive(miss_wait)
            if line is not None and json.loads(line) == {"op": "stop"}:
                return
            continue
        try:
            raw = capture()
            capture_errors = 0
        except RuntimeError:
            capture_errors += 1
            if capture_errors > CAPTURE_RETRY_LIMIT or not verify():
                raise
            line = receive(miss_wait)
            if line is not None and json.loads(line) == {"op": "stop"}:
                return
            continue
        if not visible():
            # Never emit a frame whose post-capture foreground verification failed.
            misses += 1
            if misses >= miss_limit:
                print("interact exit: foreground lost after capture", file=sys.stderr, flush=True)
                return
            line = receive(miss_wait)
            if line is not None and json.loads(line) == {"op": "stop"}:
                return
            continue
        misses = 0
        if (not 57 <= len(raw) <= 2_097_152 or raw[:8] != b"\x89PNG\r\n\x1a\n"
                or raw[16:24] != b"\0\0\x02\xd0\0\0\x06\x18"):
            raise ValueError("invalid frame")
        # An input may arrive while a frame is being captured. In that case
        # discard this pre-action image, never present it as an acknowledgement.
        current = hashlib.sha256(raw).hexdigest()
        if digest != current:
            recent.clear()
            unchanged = 0
        else:
            unchanged += 1
        line = receive(0)
        if line is None:
            seq += 1
            published = time.monotonic()
            recent = {k: t for k, t in recent.items() if published - t <= 7}
            recent[seq] = published
            digest = current
            print("PNG", seq, digest,
                  base64.b64encode(raw).decode("ascii"), flush=True)
            # Capture at most twice a second. Poll stdin throughout the idle
            # portion; on slower nodes do not add another fixed delay.
            interval = .60 if unchanged < 4 else (1.40 if unchanged < 14 else 2.25)
            line = receive(max(.62, interval - (time.monotonic() - cycle)))
        if line is not None:
            if digest != current or seq not in recent:
                # A new image has not yet been published, or this one has
                # already been acted upon. Only permit a stop.
                if json.loads(line) == {"op": "stop"}:
                    return
                print("gesture rejected: capture changed", file=sys.stderr, flush=True)
                result = None
            else:
                result = accept(line, seq, phone, time.monotonic() - published, recent)
            recent.clear()
            if result is False:
                return
            print("ACK" if result else "STALE", flush=True)
            unchanged = 0
            time.sleep(.30)
