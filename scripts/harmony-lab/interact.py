"""Stdio-only worker for an already isolated single-app HarmonyOS emulator.

Everything except the bounded gesture stream belongs to the operator. This module
never selects a device, accepts paths from stdin, or opens a listening socket.
"""
from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import json
import os
import re
import select
import sys
import time

MAX_AGE = 5.0
MAX_PACKET_BYTES = 4096
_TEXT_FORBIDDEN = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_VALID_KEYS = frozenset({"home", "enter", "backspace", "relaunch"})
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_PATH_RE = re.compile(r"/(?:home|var|root|work|tmp|etc|opt|usr|run|clt|data/local/tmp|data/app|Users)/[^\s'\",;:\])\}]+")
_SECRET_RE = re.compile(
    r"(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?|bearer\s+[A-Za-z0-9._~+/=-]{8,}|"
    r"(?:password|passwd|secret|token|apikey|api_key|private_key|storePassword|keyPassword)\s*[:=]\s*[^\s,;\"'`]+)"
)


def sanitize_diag_line(text, limit=240):
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    cleaned = _ANSI_RE.sub("", str(text))
    cleaned = _SECRET_RE.sub("[REDACTED]", cleaned)
    cleaned = _PATH_RE.sub("[PATH]", cleaned)
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", " ", cleaned).strip()
    return cleaned[:limit]


def format_diag(lines, last_error=""):
    kept = [sanitize_diag_line(line, 240) for line in (lines or []) if line is not None]
    kept = [line for line in kept if line][-30:]
    err = sanitize_diag_line(last_error, 240) if last_error else ""
    while True:
        payload = {"lines": kept}
        if err:
            payload["lastError"] = err
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(raw) <= 12288 or not kept:
            break
        kept.pop(0)
    return "DIAG " + base64.b64encode(raw).decode("ascii")


def emit_phone_diag(phone, last_error=""):
    if phone is None:
        return
    getter = getattr(phone, "recent_logs", None)
    if not callable(getter):
        return
    try:
        logs = getter(25)
    except Exception:
        logs = []
    if not isinstance(logs, list):
        return
    if not logs and not last_error:
        return
    print(format_diag(logs, last_error), flush=True)


def accept(line, seq, phone, age, matching=None, max_age=MAX_AGE):
    cmd = json.loads(line)
    if cmd == {"op": "stop"}:
        return False
    if cmd == {"op": "keyframe"}:
        return "keyframe"
    if not isinstance(cmd, dict):
        raise ValueError("invalid event")
    op = cmd.get("op")
    coords = []
    if op in ("tap", "swipe", "back", "longpress"):
        if set(cmd) != {"op", "seq", "points"}:
            raise ValueError("invalid event")
        coords = cmd["points"]
        size = {"tap": 2, "longpress": 2, "swipe": 4, "back": 0}[op]
        if (type(cmd["seq"]) is not int or not isinstance(coords, list) or len(coords) != size
                or any(type(v) is not int or not 0 <= v < (720, 1560)[i % 2]
                       for i, v in enumerate(coords))):
            raise ValueError("invalid gesture")
    elif op == "text":
        if set(cmd) != {"op", "seq", "text"}:
            raise ValueError("invalid event")
        text = cmd["text"]
        if (type(cmd["seq"]) is not int or type(text) is not str
                or not 1 <= len(text) <= 500 or _TEXT_FORBIDDEN.search(text)):
            raise ValueError("invalid gesture")
    elif op == "key":
        if set(cmd) != {"op", "seq", "key"}:
            raise ValueError("invalid event")
        if type(cmd["seq"]) is not int or cmd["key"] not in _VALID_KEYS:
            raise ValueError("invalid gesture")
    else:
        raise ValueError("invalid event")

    if cmd["seq"] != seq and matching is not None and cmd["seq"] in matching:
        age = time.monotonic() - matching[cmd["seq"]]
    elif cmd["seq"] != seq:
        print("gesture rejected: changed frame", file=sys.stderr, flush=True)
        return None
    if seq < 1 or age > max_age:
        print("gesture rejected: expired", file=sys.stderr, flush=True)
        return None
    if not phone.foreground():
        raise RuntimeError("not foreground")
    for i in range(0, len(coords), 2):
        x, y = coords[i:i+2]
        left, top, right, bottom = phone.bounds
        if not (left <= x < right and max(24, top) <= y < min(1548, bottom)):
            print("gesture rejected: window boundary", phone.bounds, file=sys.stderr, flush=True)
            return None
    if op == "tap":
        phone.tap(*coords)
    elif op == "longpress":
        phone.longpress(*coords)
    elif op == "swipe":
        phone.swipe(*coords)
    elif op == "back":
        phone.back()
    elif op == "text":
        phone.text(cmd["text"])
    elif op == "key":
        phone.key(cmd["key"])
    return True


def receive(wait):
    if not select.select([0], [], [], wait)[0]:
        return None
    data = os.read(0, MAX_PACKET_BYTES + 1)
    if not data:
        return b'{"op":"stop"}'
    while not data.endswith(b"\n") and len(data) <= MAX_PACKET_BYTES:
        if not select.select([0], [], [], 1)[0]:
            raise TimeoutError
        part = os.read(0, MAX_PACKET_BYTES + 1 - len(data))
        if not part:
            raise EOFError
        data += part
    if len(data) > MAX_PACKET_BYTES or data.count(b"\n") != 1:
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
    try:
        while time.monotonic() < deadline:
            cycle = time.monotonic()
            if not visible():
                misses += 1
                if misses >= miss_limit:
                    emit_phone_diag(phone, "foreground lost before capture")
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
                    emit_phone_diag(phone, "foreground lost after capture")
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
            current = hashlib.sha256(raw).hexdigest()
            if digest != current:
                unchanged = 0
            else:
                unchanged += 1
            line = receive(0)
            if line is None:
                seq += 1
                published = time.monotonic()
                recent = {k: t for k, t in recent.items() if published - t <= MAX_AGE}
                recent[seq] = published
                digest = current
                print("PNG", seq, digest,
                      base64.b64encode(raw).decode("ascii"), flush=True)
                # Capture at most twice a second. Poll stdin throughout the idle
                # portion; on slower nodes do not add another fixed delay.
                interval = .60 if unchanged < 4 else (1.40 if unchanged < 14 else 2.25)
                line = receive(max(.62, interval - (time.monotonic() - cycle)))
            if line is not None:
                parsed = json.loads(line)
                if parsed == {"op": "stop"}:
                    return
                if parsed == {"op": "keyframe"}:
                    continue
                if seq < 1 or not recent:
                    print("gesture rejected: capture changed", file=sys.stderr, flush=True)
                    result = None
                else:
                    result = accept(line, seq, phone, time.monotonic() - published, recent, max_age=MAX_AGE)
                if result is False:
                    return
                print("ACK" if result else "STALE", flush=True)
                unchanged = 0
                time.sleep(.30)
    except Exception as exc:
        emit_phone_diag(phone, str(exc))
        raise
