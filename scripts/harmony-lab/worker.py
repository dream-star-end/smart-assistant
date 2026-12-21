"""Run *inside* an operator-created disposable, loopback-only KVM sandbox.

The supervisor owns PG protection, the exclusive host lease and resource caps.
This process does not mount paths, accept terms, download software or sign apps.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import sys
import tempfile
import time

sys.path[:0] = [str(Path(__file__).resolve().parent), "/appkit"]
from interact import interact, receive
from device_lab import harmony
from preview import _check_png

APP = "com.congjianai.clarvy"
NAME = "ClarvyPrivate"
ABILITY = "EntryAbility"
BIN = "/clt/emulator/Emulator"
HAP = Path("/app/clarvy.hap")
PROJECT_DIGEST = None
SDK = "/dev/shm/slot/SDK"
HVD = "/work/hvd"
PORT = "14433"
TARGET = "127.0.0.1:" + PORT


def require(ok):
    if not ok:
        raise RuntimeError("device verification failed")


def stage(name):
    if receive(0) is not None:
        raise SystemExit(0)
    print("STAGE", name, flush=True)


def run(args, timeout=10, limit=65536):
    result = sp.run(args, capture_output=True, stdin=sp.DEVNULL, timeout=timeout)
    require(result.returncode == 0 and len(result.stdout) + len(result.stderr) <= limit)
    return result.stdout


def hdc(args, **opts):
    return run(["hdc", *args], **opts)


def command(*args, **opts):
    return hdc(["-t", TARGET, *args], **opts)


def kvm():
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if os.readlink(proc/"exe") != BIN:
                continue
            links = []
            for fd in (proc/"fd").iterdir():
                try:
                    links.append(os.readlink(fd))
                except OSError:
                    pass
            if any("kvm-vm" in h for h in links) and sum("kvm-vcpu" in h for h in links) == 4:
                return True
        except OSError:
            continue
    return False


def bound():
    return kvm() and harmony.devices(hdc) == {TARGET: "ready"}


def wait_boot(proc):
    end = time.monotonic() + 450
    vm_limit = time.monotonic() + 60
    next_timeout = 0.0
    while time.monotonic() < end:
        if receive(2) is not None:
            raise SystemExit(0)
        require(proc.poll() is None or kvm())
        if not kvm():
            if time.monotonic() >= vm_limit:
                raise RuntimeError("KVM did not start")
            continue
        devices = harmony.devices(hdc)
        require(not (set(devices) - {TARGET}) and devices.get(TARGET) != "unauthorized")
        if devices.get(TARGET) != "ready":
            try:
                hdc(["tconn", TARGET], timeout=4)
            except sp.TimeoutExpired:
                pass
            continue
        try:
            if command("shell", "param", "get", "bootevent.boot.completed").strip() in (b"true", b"1"):
                require(command("shell", "param", "get", "const.ohos.apiversion").strip() == b"20")
                return
            # The display's idle timer can run well before boot.completed on a
            # throttled cold boot. Only the new, uniquely bound private HVD is
            # eligible. No unlock, key event, privilege grant or AA retry.
            if PROJECT_DIGEST and time.monotonic() >= next_timeout:
                next_timeout = time.monotonic() + 10
                if command("shell", "param", "get", "const.ohos.apiversion").strip() == b"20":
                    command("shell", "power-shell", "timeout", "-o", "900000")
        except sp.TimeoutExpired:
            continue
    raise TimeoutError


def project(digest, source):
    # Called only by the separate project entrypoint in a fresh tmpfs.
    global APP, ABILITY, HAP, PROJECT_DIGEST
    from project_hap import inspect_hap
    from project_input import receive as receive_project
    require(os.geteuid() != 0 and re.fullmatch("[0-9a-f]{64}", digest) and PROJECT_DIGEST is None)
    home = Path("/work/preview")
    home.mkdir(mode=0o700)
    dest = home/"entry.hap"
    claimed = receive_project(source, dest, digest)
    bundle, ability = inspect_hap(dest.read_bytes())
    require(claimed == bundle)
    APP, ABILITY, HAP, PROJECT_DIGEST = bundle, ability, dest, digest


def approved():
    if PROJECT_DIGEST is not None:
        digest = PROJECT_DIGEST
        require(HAP == Path("/work/preview/entry.hap") and HAP.stat().st_nlink == 1
                and HAP.stat().st_uid == os.getuid() and not HAP.parent.stat().st_mode & 0o077)
    else:
        digest = Path("/app/approved.sha256").read_text().strip()
    require(re.fullmatch("[0-9a-f]{64}", digest) and HAP.resolve() == HAP and
            HAP.is_file() and not os.access(HAP, os.W_OK) and not os.access("/app", os.W_OK))
    with HAP.open("rb") as f:
        require(hashlib.file_digest(f, "sha256").hexdigest() == digest)


def install():
    stage("install")
    require(bound())
    approved()
    bundles = command("shell", "bm", "dump", "-a", limit=1024**2)
    require(len(bundles) > 40 and len(re.findall(rb"\b(?:com|ohos|org)\.", bundles)) >= 2
            and APP.encode() not in bundles and not harmony._FAIL.search(bundles))
    Path("/work/tried-install").touch(exist_ok=False)
    result = command("install", str(HAP), timeout=85).lower()
    require(b"install bundle successfully" in result and b"fail" not in result)
    dump = command("shell", "bm", "dump", "-n", APP, limit=1024**2)
    require(APP.encode() in dump and ABILITY.encode() in dump)


def capture(phone):
    remote = "/data/local/tmp/clarvy-" + secrets.token_hex(12) + ".png"
    with tempfile.TemporaryDirectory(dir="/work") as tmp:
        dest = Path(tmp)/Path(remote).name
        try:
            phone._hdc("shell", "snapshot_display", "-f", remote, "-t", "png")
            phone._hdc("file", "recv", remote, str(dest))
            _check_png(dest)
            return dest.read_bytes()
        finally:
            phone._hdc("shell", "rm", "-f", remote)


def main(session=interact, prepare=None):
    os.umask(0o077)
    require(os.getuid() != 0 and not os.environ.get("SSH_AUTH_SOCK") and
            sorted(x.name for x in Path("/sys/class/net").iterdir()) == ["lo"] and
            not Path("/var/lib/postgresql").exists() and not Path("/run/postgresql").exists() and
            not Path(HVD).exists() and not Path("/work/tried-install").exists())
    with open("/dev/kvm", "rb+", buffering=0) as f:
        require(fcntl.ioctl(f.fileno(), 0xae00) == 12)
    stage("image")
    approved()
    image = Path(SDK)/"system-image/HarmonyOS-6.0.0/phone_all_x86/sdk-pkg.json"
    meta = json.loads(image.read_bytes())["data"]
    require(meta["apiVersion"] == "20" and meta["releaseType"] == "Release" and meta["version"] == "6.0.0.48")
    Path(HVD).mkdir()
    run([BIN, "-create", NAME, "-deviceType", "phone", "-osVersion", "HarmonyOS 6.0.0(20)",
         "-instancePath", HVD, "-imageRoot", SDK, "-storage", "6", "-memory", "4",
         "-hotBoot", "false", "-screen", "720 1560 320 6.5"], timeout=45)
    require((Path(HVD)/NAME/"config.ini").is_file())
    sp.run(["hdc", "start"], stdin=sp.DEVNULL, capture_output=True, timeout=10)
    require(not harmony.devices(hdc))
    stage("boot")
    emu = sp.Popen([BIN, "-start", NAME, "-instancePath", HVD, "-imageRoot", SDK,
                    "-bootMode", "coldboot", "-hdcPort", PORT], cwd="/work",
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        boot_started = time.monotonic()
        wait_boot(emu)
        slow_boot = time.monotonic() - boot_started > 160
        if prepare:
            require(bound())
            prepare(command)
        install()
        stage("launch")
        # The boot flag can precede the first usable home window by seconds.
        # Confirm consecutive real WMS focus reports before dispatching AA.
        # System readiness can trail the reported boot flag on a slow host.
        # Do not shorten the known good settle window or replay a rejected AA.
        settle = 22 if slow_boot else 14
        if prepare:
            # The power service may start late or reset its policy during boot.
            if receive(10) is not None:
                return
            require(bound())
            prepare(command)
            settle -= 10
        if receive(settle) is not None:
            return
        stable = 0
        focus = None
        for _ in range(20):
            if receive(1.5) is not None:
                return
            require(bound())
            dump = command("shell", "hidumper", "-s", "WindowManagerService", "-a", "-a", limit=1024**2)
            match = re.search(rb"(?m)^\s*Focus window\s*:\s*([0-9]+)\s*$", dump)
            current = match[1] if match and b"WindowName" in dump else None
            stable = stable + 1 if current and current == focus else 0
            focus = current
            if stable >= 2:
                break
        require(stable >= 2)
        reply = command("shell", "aa", "start", "-a", ABILITY, "-b", APP, "-m", "entry", timeout=45)
        if b"start ability successfully" not in reply.lower() or harmony._FAIL.search(reply):
            codes = re.findall(rb"\b[0-9]{5,10}\b", reply)[:2]
            print("launch rejected", codes, file=sys.stderr, flush=True)
            raise RuntimeError("no positive AA acknowledgement")
        phone = harmony.Harmony(hdc, TARGET, APP, ABILITY)
        for _ in range(40):
            if receive(.5) is not None:
                return
            if phone.foreground():
                break
        require(phone.foreground())
        session(phone, lambda: capture(phone), bound)
    finally:
        try:
            run([BIN, "-stop", NAME, "-instancePath", HVD], timeout=6)
        finally:
            if emu.poll() is None:
                emu.terminate()
                try:
                    emu.wait(2)
                except sp.TimeoutExpired:
                    emu.kill()
                    emu.wait(2)
            # The SDK daemon can outlive the emulator and ignores systemd's
            # group SIGTERM. Stop just this disposable, private-loopback HDC.
            sp.run(["hdc", "kill"], stdin=sp.DEVNULL, stdout=sp.DEVNULL,
                   stderr=sp.DEVNULL, timeout=4, check=True)


if __name__ == "__main__":
    main()
