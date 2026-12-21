"""Translate the existing single-slot AppKit lease and private cast socket to stdio."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import sys
import threading
import time

from worker import require


def check(cfg):
    kit = Path(cfg["appkit"])
    require(sys.platform == "linux" and kit.resolve() == kit and kit.is_dir())
    sys.path.insert(0, str(kit / "device_pool"))
    import avd
    import jobs  # Also selects the pinned AppKit device_lab implementations.
    from pool import registry
    sdk = Path(os.environ["ANDROID_HOME"])
    require(all(os.access(sdk / p, os.X_OK) for p in ("emulator/emulator", "platform-tools/adb")))
    require(all(shutil.which(k) for k in ("java", "aapt2", "apksigner", "node")))
    avd._check_kvm_api()
    db, slots = registry(Path(cfg["pool"]))
    slot = slots[cfg["slot"]]
    require(slot["kind"] == "android-avd" and slot["accel"] == "kvm")
    require(any(r["slot"] == slot["id"] and r["state"] == "idle" for r in db.status()))
    require(jobs.usable_app(cfg["app"]) and Path(cfg["artifact"]).is_file())
    require((Path(os.environ["ANDROID_AVD_HOME"]) / (slot["avd"] + ".avd/config.ini")).is_file())


class Android:
    def __init__(self, path, stopped):
        from cast_bridge import exchange
        self.exchange, self.path, self.stopped = exchange, path, stopped
        code, _, body = exchange(path, {"hello": True})
        require(code == 200)
        self.session = json.loads(body)["session"]
        self.cursor = 0

    def call(self, route, data):
        return self.exchange(self.path, dict(session=self.session, route=route, data=data))

    def frame(self):
        code, seq, frame = self.call("/frame", dict(after=self.cursor))
        if self.cursor == 0:
            until = time.monotonic() + 15
            while code == 204 and time.monotonic() < until and not self.stopped.is_set():
                code, seq, frame = self.call("/frame", dict(after=0))
        require(code == 200 and seq > self.cursor)
        self.cursor = seq
        return frame, seq

    def act(self, op, points, frame, deadline):
        if self.stopped.is_set() or time.monotonic() >= deadline:
            return False
        coords = dict(zip(("x", "y", "x2", "y2"), points))
        code, _, _ = self.call("/action", dict(op=op, frame=frame, **coords))
        if code == 409:
            return False
        require(code == 200)
        # The socket first confirms admission, not execution. Only a newly
        # delivered, post-action frame clears Live.busy and establishes ACK.
        until = time.monotonic() + 3
        while not self.stopped.is_set() and time.monotonic() < until:
            self.frame()
            status, _, data = self.call("/status", {})
            require(status == 200)
            result = json.loads(data)
            if not result["busy"]:
                return result["code"] == "ok"
        raise TimeoutError()


@contextmanager
def open_device(cfg, scratch, stop, emit, released):
    from avd import run_avd
    from cast_bridge import endpoint
    from cast_session import Options
    from jobs import pin_apk, _check_apk, link
    from pool import perform, registry
    db, slots = registry(Path(cfg["pool"]))
    slot = slots[cfg["slot"]]
    require(slot["kind"] == "android-avd" and slot["accel"] == "kvm")
    apk = scratch / "test.apk"
    pin_apk(Path(cfg["artifact"]), cfg["digest"], apk)
    _check_apk(apk, cfg["app"])
    bridge, work = scratch / "watch", scratch / "guest"
    bridge.mkdir(mode=0o700)
    work.mkdir(mode=0o700)
    path = endpoint(bridge)
    live = Options(bridge, 600, True, (), "", sdk=True, fps=12)
    outcome = []

    def stage(name):
        if name in ("avd_boot", "install", "launch"):
            emit("STAGE " + ("boot" if name == "avd_boot" else name))

    def run(cancel):
        with link.lease("android", "emulator-" + str(slot["port"])):
            return run_avd(slot, apk, cfg["app"], 1200, cancel, work, live=live, on_stage=stage)

    def execute():
        outcome.append(perform(db, slot, run, wait=0, stop=stop, timeout=1200))

    thread = threading.Thread(target=execute)
    thread.start()
    device = None
    try:
        until = time.monotonic() + 560
        while not os.path.exists(path):
            require(thread.is_alive() and time.monotonic() < until and not stop.wait(.1))
        device = Android(path, stop)
        yield device
    finally:
        stop.set()
        if device and thread.is_alive():
            try:
                device.call("/action", {"op": "stop"})
            except (OSError, ValueError):
                pass
        thread.join()
        require(outcome and outcome[0]["clean"])
        released.set()
