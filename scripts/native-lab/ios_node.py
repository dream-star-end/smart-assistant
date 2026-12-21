"""Offline Mac worker. Only drive a simulator created in this invocation."""
from contextlib import contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import time
import uuid

from worker import require


def bundle_digest(app):
    """Stable path/content digest. Only plain simulator bundles are accepted."""
    require(app.is_dir() and app.resolve() == app and app.suffix == ".app")
    manifest = hashlib.sha256()
    for path in sorted(app.rglob("*")):
        require(not path.is_symlink())
        if path.is_dir():
            continue
        require(path.is_file())
        h = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(262144), b""):
                h.update(chunk)
        manifest.update(os.fsencode(path.relative_to(app)) + b"\0" + h.digest())
    return manifest.hexdigest()


def sim(*args, timeout=60):
    return subprocess.check_output(["/usr/bin/xcrun", "simctl", *args], stdin=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=timeout)


def rpc(method, path, data=None, timeout=3):
    # No redirects, proxy environment, arbitrary URLs or exposed driver ports.
    conn = http.client.HTTPConnection("127.0.0.1", 4723, timeout=timeout)
    try:
        body = json.dumps(data).encode() if data is not None else None
        conn.request(method, path, body, {"Content-Type": "application/json"})
        response = conn.getresponse()
        require(response.status == 200)
        raw = response.read(1024 * 1024 + 1)
        require(len(raw) <= 1024 * 1024)
        return json.loads(raw)["value"]
    finally:
        conn.close()


def check(cfg):
    require(sys.platform == "darwin" and cfg["device"] == "com.apple.CoreSimulator.SimDeviceType.iPhone-13")
    require(re.fullmatch(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d+-\d+(?:-\d+)?", cfg["runtime"]))
    require(Path(cfg["artifact"]).is_dir())
    runtimes = json.loads(sim("list", "runtimes", "-j", timeout=3))["runtimes"]
    require(any(r["identifier"] == cfg["runtime"] and r["isAvailable"] for r in runtimes))
    require(rpc("GET", "/status", timeout=1)["ready"] is True)


class IOS:
    def __init__(self, udid, app, stop):
        self.udid, self.app, self.stop = udid, app, stop
        self.session = None

    def attach(self):
        caps = {"platformName": "iOS", "appium:automationName": "XCUITest", "appium:udid": self.udid,
                "appium:bundleId": self.app, "appium:noReset": True, "appium:autoLaunch": False,
                "appium:newCommandTimeout": 30, "appium:waitForIdleTimeout": 1}
        result = rpc("POST", "/session", {"capabilities": {"alwaysMatch": caps}}, timeout=150)
        require(re.fullmatch("[a-zA-Z0-9-]{1,96}", result["sessionId"]))
        self.session = "/session/" + result["sessionId"]
        actual = result["capabilities"]
        require(actual.get("appium:udid", actual.get("udid", "")).lower() == self.udid.lower())
        rect = rpc("GET", self.session + "/window/rect")
        require((rect["width"], rect["height"]) == (390, 844))

    def guard(self):
        require(not self.stop.is_set())
        app = rpc("POST", self.session + "/execute/sync", {"script": "mobile: activeAppInfo", "args": []})
        require(app["bundleId"] == self.app and type(app["pid"]) is int and app["pid"] > 0)
        return app["pid"]

    def frame(self):
        pid = self.guard()
        png = sim("io", self.udid, "screenshot", "--type=png", "-", timeout=3)
        require(pid == self.guard())
        return png, (pid, hashlib.sha256(png).digest())

    def act(self, op, points, token, deadline):
        # iOS has no Android-style system Back. Use the native leading-edge gesture.
        if op == "back":
            points = [1, 422, 310, 422]
        _, current = self.frame()
        if current != token or self.stop.is_set() or time.monotonic() >= deadline:
            return False
        def move(x, y, duration):
            return {"type": "pointerMove", "origin": "viewport", "duration": duration, "x": x, "y": y}
        steps = [move(*points[:2], 0), {"type": "pointerDown", "button": 0}]
        if len(points) == 4:
            steps.append(move(*points[2:], 300))
        steps.append({"type": "pointerUp", "button": 0})
        rpc("POST", self.session + "/actions", {"actions": [
            {"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"}, "actions": steps}]})
        require(self.guard() == token[0])
        return True


@contextmanager
def open_device(cfg, scratch, stop, emit, released):
    source = Path(cfg["artifact"])
    require(bundle_digest(source) == cfg["digest"])
    app = scratch / "Test.app"
    shutil.copytree(source, app, symlinks=True)
    require(bundle_digest(app) == cfg["digest"])
    info = plistlib.loads((app / "Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == cfg["app"] and info["CFBundleSupportedPlatforms"] == ["iPhoneSimulator"])
    require(not stop.is_set())
    emit("STAGE boot")
    udid = sim("create", "Clarvy-" + uuid.uuid4().hex, cfg["device"], cfg["runtime"]).decode().strip()
    require(str(uuid.UUID(udid)) == udid.lower())
    device = IOS(udid, cfg["app"], stop)
    try:
        sim("boot", udid)
        sim("bootstatus", udid, timeout=180)
        require(not stop.is_set())
        emit("STAGE install")
        sim("install", udid, str(app))
        require(not stop.is_set())
        emit("STAGE launch")
        sim("launch", udid, cfg["app"])
        device.attach()
        device.guard()
        yield device
    finally:
        try:
            if device.session:
                rpc("DELETE", device.session, timeout=5)
        finally:
            try:
                sim("shutdown", udid)
            finally:
                sim("delete", udid)
                released.set()
