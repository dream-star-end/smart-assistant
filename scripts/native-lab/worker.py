"""Entry point for a dedicated, offline simulator account, never for the master."""
import base64
import collections
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import queue
import re
import signal
import sys
import tempfile
import threading
import time

from PIL import Image, features

ROOT = Path(__file__).resolve().parent
SIZES = {"android": ((720, 1560), (540, 1170)), "ios": ((390, 844), (390, 844))}


def require(ok):
    if not ok:
        raise ValueError("unverified simulator")


def emit(line):
    print(line, file=sys.__stdout__, flush=True)


def encode(raw, platform, video):
    """Lossy WebP contains one independent VP8 keyframe. Never send the RIFF container."""
    size, target = SIZES[platform]
    require(0 < len(raw) <= 16 * 1024**2)
    with Image.open(io.BytesIO(raw), formats=["PNG"]) as image:
        require(image.size == ((1170, 2532) if platform == "ios" else size))
        image = image.convert("RGB")
        if image.size != size:
            image = image.resize(size, Image.Resampling.BILINEAR)
        identity = hashlib.sha256(image.tobytes()).hexdigest()
        output = io.BytesIO()
        if not video:
            image.save(output, "PNG", compress_level=2)
            data = output.getvalue()
            require(len(data) <= 2097152)
            return hashlib.sha256(data).hexdigest(), data
        if size != target:
            image = image.resize(target, Image.Resampling.BILINEAR)
        image.save(output, "WEBP", quality=76, method=0)
        data = output.getvalue()
        require(data[:4] == b"RIFF" and data[8:16] == b"WEBPVP8 ")
        n = int.from_bytes(data[16:20], "little")
        require(10 <= n <= 524288 and len(data) == 20 + n + (n % 2))
        return identity, data[20:20+n]


def matches(command, platform):
    if type(command) is not dict or set(command) != {"seq", "points", "op"}:
        return False
    op, points = command["op"], command["points"]
    return (type(command["seq"]) is int and type(op) is str and type(points) is list
            and len(points) == {"tap": 2, "swipe": 4, "back": 0}.get(op)
            and all(type(x) is int and 0 <= x < SIZES[platform][0][i % 2]
                    for i, x in enumerate(points)))


def read_controls(source, actions, stop, platform):
    try:
        while not stop.is_set():
            raw = source.readline(513)
            if not raw or len(raw) > 512 or not raw.endswith(b"\n"):
                break
            cmd = json.loads(raw)
            if not matches(cmd, platform):
                break  # Includes stop. Never allow a command after release.
            actions.put_nowait(cmd)
    except (ValueError, OSError, queue.Full):
        pass
    finally:
        stop.set()


def stream(device, platform, video, actions, stop):
    serial = 0
    history = collections.deque(maxlen=32)
    end = time.monotonic() + 600
    while not stop.is_set() and time.monotonic() < end:
        before = time.monotonic()
        frame, token = device.frame()
        if stop.is_set():
            break
        identity, payload = encode(frame, platform, video)
        if stop.is_set():
            break
        if time.monotonic() - before > (2 if video else 5):
            if serial == 0:
                continue  # Cold start: discard the slow sample, never let it enable control.
            break
        serial += 1
        history.append((serial, before, identity, token))
        prefix = f"VP8 {serial} K" if video else f"PNG {serial}"
        emit(f"{prefix} {identity} " + base64.b64encode(payload).decode("ascii"))
        try:
            action = actions.get(timeout=max(.001, (.1 if video else .55) - (time.monotonic() - before)))
        except queue.Empty:
            continue
        if stop.is_set():
            break
        match = next((x for x in history if x[0] == action["seq"]), None)
        # A frame which changed and changed back cannot revive an older input.
        ok = (match and time.monotonic() - match[1] < (2.1 if video else 6)
              and all(x[2] == identity for x in history if x[0] >= action["seq"])
              and device.act(action["op"], action["points"], match[3], match[1] + (2.1 if video else 6)))
        history.clear()
        emit("ACK" if ok else "STALE")


def main(platform, mode, *pins):
    require(platform in SIZES and mode in ("probe", "video", "start"))
    require(os.geteuid() != 0)
    config = ROOT / (platform + ".json")
    for path in (ROOT, config):
        st = path.lstat()
        require(st.st_uid == 0 and not st.st_mode & 0o022 and path.resolve() == path)
    cfg = json.loads(config.read_text(encoding="utf-8"))
    require(cfg["isolated"] is True and re.fullmatch(r"[A-Za-z][\w-]*(?:\.[\w-]+)+", cfg["app"], re.ASCII))
    require(re.fullmatch("[0-9a-f]{64}", cfg["digest"]))
    state = Path(cfg["state"])
    require(state.resolve() == state and state.is_dir() and state.stat().st_uid == os.getuid()
            and not state.stat().st_mode & 0o077)
    sys.modules.setdefault("worker", sys.modules[__name__])
    sys.path.insert(0, str(ROOT))
    if platform == "android":
        import android_node as node
    else:
        import ios_node as node
    with (state / "native.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        dirty = state / "unconfirmed"
        require(not dirty.exists())
        if mode == "probe":
            require(not pins)
            node.check(cfg)
            emit(json.dumps(dict(protocol=1, platform=platform, app=cfg["app"],
                                 digest=cfg["digest"], video=features.check("webp"))))
            return
        require(pins == (cfg["digest"],) and (mode != "video" or features.check("webp")))
        emit("STAGE image")
        actions, stop = queue.Queue(1), threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        signal.signal(signal.SIGHUP, lambda *_: stop.set())
        threading.Thread(target=read_controls, args=(os.fdopen(os.dup(0), "rb", buffering=0), actions, stop, platform), daemon=True).start()
        node.check(cfg)
        if stop.is_set():
            return
        # Never reuse the slot after SIGKILL, failed cleanup or a lost driver.
        dirty.touch(exist_ok=False)
        released = threading.Event()
        try:
            with tempfile.TemporaryDirectory(dir=state) as scratch:
                with node.open_device(cfg, Path(scratch), stop, emit, released) as device:
                    try:
                        stream(device, platform, mode == "video", actions, stop)
                    finally:
                        stop.set()
        finally:
            if released.is_set():
                dirty.unlink()


if __name__ == "__main__":
    os.umask(0o077)
    # The private stream contains only protocol frames, never AppKit CLI diagnostics.
    sys.stdout = sys.stderr
    try:
        main(*sys.argv[1:])
    except Exception:
        sys.exit("native simulator unavailable")
