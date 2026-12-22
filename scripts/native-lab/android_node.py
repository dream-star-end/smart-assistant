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
    def __init__(self, path, stopped, adapter=None, diag_box=None):
        from cast_bridge import exchange
        self.exchange, self.path, self.stopped = exchange, path, stopped
        self.adapter = adapter
        self._diag_box = diag_box
        code, _, body = exchange(path, {"hello": True})
        require(code == 200)
        self.session = json.loads(body)["session"]
        self.cursor = 0

    def call(self, route, data):
        return self.exchange(self.path, dict(session=self.session, route=route, data=data))

    def recent_logs(self, max_lines=30):
        adapter = getattr(self, "adapter", None)
        if adapter is not None:
            try:
                logs = adapter.recent_logs(max_lines)
                if logs:
                    return logs
            except Exception:
                pass
        box = getattr(self, "_diag_box", None)
        if isinstance(box, dict) and isinstance(box.get("lines"), list):
            return list(box["lines"])[-max_lines:]
        return []

    def frame(self, wait_seconds=0):
        code, seq, frame = self.call("/frame", dict(after=self.cursor))
        budget = 15 if self.cursor == 0 else wait_seconds
        if budget > 0:
            until = time.monotonic() + budget
            while code == 204 and time.monotonic() < until and not self.stopped.is_set():
                code, seq, frame = self.call("/frame", dict(after=self.cursor))
        require(code == 200 and seq > self.cursor)
        self.cursor = seq
        return frame, seq

    def _direct_act(self, op, payload):
        adapter = getattr(self, "adapter", None)
        if adapter is None:
            return False
        if not (op == "key" and payload == "relaunch"):
            if not adapter.foreground():
                return False
        if op == "tap":
            adapter.tap(*payload)
        elif op == "swipe":
            adapter.swipe(*payload)
        elif op == "back":
            adapter.back()
        elif op == "longpress":
            adapter.longpress(*payload)
        elif op == "text":
            adapter.text(payload)
        elif op == "key":
            adapter.key(payload)
        else:
            return False
        return True

    def act(self, op, points, frame, deadline):
        if self.stopped.is_set() or time.monotonic() >= deadline:
            return False
        if op == "text":
            payload = dict(op="text", frame=frame, text=points)
        elif op == "key":
            payload = dict(op="key", frame=frame, key=points)
        elif op in ("tap", "swipe", "back", "longpress"):
            coords = dict(zip(("x", "y", "x2", "y2"), points))
            payload = dict(op=op, frame=frame, **coords)
        else:
            return False
        code, _, _ = self.call("/action", payload)
        if code == 409:
            return self._direct_act(op, points)
        require(code == 200)
        # The socket first confirms admission, not execution. Only a newly
        # delivered, post-action frame clears Live.busy and establishes ACK.
        wait_limit = 15 if (op == "key" and points in ("relaunch", "home")) else (8 if op == "text" else 3)
        until = time.monotonic() + wait_limit
        while not self.stopped.is_set() and time.monotonic() < until:
            self.frame(max(0, until - time.monotonic()))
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
    import cast_session
    from cast_session import Options
    from jobs import pin_apk, _check_apk, link
    from pool import perform, registry
    from android import Android as DeviceAndroid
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
    adapter_box = {"adapter": None}
    diag_box = {"lines": []}

    def _make_adapter(job):
        def _run_adb(args, **opts):
            require(len(args) >= 2 and args[0] == "-s" and args[1] == job.serial)
            return job.adb(list(args[2:]), timeout=opts.get("timeout", 20), binary=True)
        return DeviceAndroid(_run_adb, job.serial, job.app, "")

    orig_live = cast_session.Live

    class _ObservedLive(orig_live):
        def __init__(self, job, options):
            super().__init__(job, options)
            adapter_box["adapter"] = _make_adapter(job)

        def run(self):
            try:
                return super().run()
            finally:
                if self.error is not None and adapter_box["adapter"] is not None:
                    try:
                        diag_box["lines"] = adapter_box["adapter"].recent_logs(30)
                    except Exception:
                        pass

    cast_session.Live = _ObservedLive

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
        device = Android(path, stop, adapter=adapter_box["adapter"], diag_box=diag_box)
        yield device
    finally:
        stop.set()
        if device and thread.is_alive():
            try:
                device.call("/action", {"op": "stop"})
            except (OSError, ValueError):
                pass
        thread.join()
        cast_session.Live = orig_live
        require(outcome and outcome[0]["clean"])
        released.set()
