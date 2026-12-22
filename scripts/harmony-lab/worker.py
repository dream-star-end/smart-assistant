"""Run *inside* an operator-created disposable, loopback-only KVM sandbox.

The supervisor owns PG protection, the exclusive host lease and resource caps.
This process does not mount paths, accept terms, download software or sign apps.
"""
import array
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import socket
import subprocess as sp
import sys
import tempfile
import time

sys.path[:0] = [str(Path(__file__).resolve().parent), "/appkit"]
from interact import emit_phone_diag, interact, receive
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
WARM_DIR = Path("/run/clarvy-hm-warm")
ATTACH_SOCK = WARM_DIR / "attach.sock"
READY_MARK = WARM_DIR / "ready"
ATTACHED_MARK = WARM_DIR / "attached"
WARM_IDLE_TTL = 720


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


def wait_boot(proc, on_tick=None, allow_power_wake=False):
    end = time.monotonic() + 450
    vm_limit = time.monotonic() + 60
    next_timeout = 0.0
    while time.monotonic() < end:
        if on_tick is not None:
            on_tick()
        elif receive(2) is not None:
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
            if (PROJECT_DIGEST or allow_power_wake) and time.monotonic() >= next_timeout:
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
    dump = b""
    for _ in range(8):
        dump = command("shell", "bm", "dump", "-n", APP, limit=1024**2)
        if APP.encode() in dump and ABILITY.encode() in dump and not harmony._FAIL.search(dump):
            return
        time.sleep(0.5)
    print("bm dump verify failed", len(dump), repr(dump[:240]), file=sys.stderr, flush=True)
    require(False)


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


def _create_hvd():
    Path(HVD).mkdir()
    run([BIN, "-create", NAME, "-deviceType", "phone", "-osVersion", "HarmonyOS 6.0.0(20)",
         "-instancePath", HVD, "-imageRoot", SDK, "-storage", "6", "-memory", "4",
         "-hotBoot", "false", "-screen", "720 1560 320 6.5"], timeout=45)
    require((Path(HVD)/NAME/"config.ini").is_file())


def _wms_focus_state(dump):
    match = re.search(rb"(?m)^\s*Focus window\s*:\s*([0-9]+)\s*$", dump)
    if not match or b"WindowName" not in dump:
        return None, False
    focus_id = match[1]
    locked = False
    lines = dump.splitlines()
    headers = [i for i, line in enumerate(lines)
               if line.split()[:5] == [b"WindowName", b"DisplayId", b"Pid", b"WinId", b"Type"]]
    if len(headers) == 1:
        for line in lines[headers[0] + 1:]:
            row = line.split()
            if not row or line.strip().startswith((b"-", b"Focus window", b"total window")):
                break
            if len(row) >= 5 and row[3] == focus_id:
                locked = row[4] == b"2110" or b"ScreenLock" in row[0]
                break
    return focus_id, locked


def _wait_wms_stable(check_stdin=True, quick=False, on_tick=None):
    stable = 0
    focus = None
    step = 0.5 if quick else 1.5
    attempts = 10 if quick else 24
    need = 1 if quick else 2
    for _ in range(attempts):
        if on_tick is not None:
            on_tick(step)
        elif check_stdin:
            if receive(step) is not None:
                return False
        else:
            time.sleep(step)
        require(bound())
        dump = command("shell", "hidumper", "-s", "WindowManagerService", "-a", "-a", limit=1024**2)
        current, _ = _wms_focus_state(dump)
        if need == 1:
            if current:
                return True
            continue
        stable = stable + 1 if current and current == focus else 0
        focus = current
        if stable >= need:
            return True
    print("wms stable timeout", focus, f"stable={stable}", f"quick={quick}", file=sys.stderr, flush=True)
    require(stable >= need)
    return True


def _launch_and_interact(session, prepare, quick=False):
    stage("launch")
    if not _wait_wms_stable(check_stdin=True, quick=quick):
        print("launch stopped while waiting wms", file=sys.stderr, flush=True)
        return
    reply = command("shell", "aa", "start", "-a", ABILITY, "-b", APP, "-m", "entry", timeout=45)
    if b"10106102" in reply:
        # On a fresh private API 20 HVD, initial boot can present SCBScreenLock
        # which HarmonyOS dismisses asynchronously on the first AA start attempt;
        # wait for unlocked WMS focus and retry up to 3 times.
        for retry_idx in range(1, 4):
            last_state = (None, True)
            for _ in range(24):
                if receive(0.5) is not None:
                    print("launch stopped during unlock wait", file=sys.stderr, flush=True)
                    return
                require(bound())
                dump = command("shell", "hidumper", "-s", "WindowManagerService", "-a", "-a", limit=1024**2)
                cur, locked = _wms_focus_state(dump)
                last_state = (cur, locked)
                if cur and not locked:
                    break
            print("launch retrying aa after 10106102", f"attempt={retry_idx}", last_state, file=sys.stderr, flush=True)
            if prepare:
                prepare(command)
            reply = command("shell", "aa", "start", "-a", ABILITY, "-b", APP, "-m", "entry", timeout=45)
            if b"10106102" not in reply:
                break
    if b"start ability successfully" not in reply.lower() or harmony._FAIL.search(reply):
        codes = re.findall(rb"\b[0-9]{5,10}\b", reply)[:2]
        print("launch rejected", codes, file=sys.stderr, flush=True)
        raise RuntimeError("no positive AA acknowledgement")
    phone = harmony.Harmony(hdc, TARGET, APP, ABILITY)
    for _ in range(40):
        if receive(.5) is not None:
            print("launch stopped before foreground", file=sys.stderr, flush=True)
            return
        if phone.foreground():
            break
    if not phone.foreground():
        emit_phone_diag(phone, "launch foreground timeout")
        require(False)
    print("launch foreground ok", phone.bounds, file=sys.stderr, flush=True)
    session(phone, lambda: capture(phone), bound)


def _check_sandbox():
    os.umask(0o077)
    require(os.getuid() != 0 and not os.environ.get("SSH_AUTH_SOCK") and
            sorted(x.name for x in Path("/sys/class/net").iterdir()) == ["lo"] and
            not Path("/var/lib/postgresql").exists() and not Path("/run/postgresql").exists() and
            not Path(HVD).exists() and not Path("/work/tried-install").exists())
    with open("/dev/kvm", "rb+", buffering=0) as f:
        require(fcntl.ioctl(f.fileno(), 0xae00) == 12)
    image = Path(SDK)/"system-image/HarmonyOS-6.0.0/phone_all_x86/sdk-pkg.json"
    meta = json.loads(image.read_bytes())["data"]
    require(meta["apiVersion"] == "20" and meta["releaseType"] == "Release" and meta["version"] == "6.0.0.48")


def _stop_emulator(emu, paused=False):
    if paused and emu.poll() is None:
        try:
            os.kill(emu.pid, signal.SIGCONT)
        except OSError:
            pass
    try:
        run([BIN, "-stop", NAME, "-instancePath", HVD], timeout=6)
    except Exception:
        pass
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


def main(session=interact, prepare=None):
    _check_sandbox()
    stage("image")
    approved()
    _create_hvd()
    sp.run(["hdc", "start"], stdin=sp.DEVNULL, capture_output=True, timeout=10)
    require(not harmony.devices(hdc))
    stage("boot")
    emu = sp.Popen([BIN, "-start", NAME, "-instancePath", HVD, "-imageRoot", SDK,
                    "-bootMode", "coldboot", "-hdcPort", PORT], cwd="/work",
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        boot_started = time.monotonic()
        wait_boot(emu, allow_power_wake=bool(prepare))
        slow_boot = time.monotonic() - boot_started > 160
        if prepare:
            require(bound())
            prepare(command)
        install()
        # Cold boot needs brief settling for SceneBoard / launcher before AA launch.
        settle = 16 if slow_boot else 10
        if prepare:
            if receive(6) is not None:
                return
            require(bound())
            prepare(command)
            settle -= 6
        if receive(settle) is not None:
            return
        _launch_and_interact(session, prepare, quick=False)
    finally:
        _stop_emulator(emu)


def _accept_warm_attach(srv, timeout):
    if not select.select([srv], [], [], timeout)[0]:
        return None
    conn, _ = srv.accept()
    fds = array.array("i")
    try:
        data, ancdata, _, _ = conn.recvmsg(128, socket.CMSG_SPACE(2 * fds.itemsize))
        for cmsg_level, cmsg_type, cmsg_data in ancdata:
            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                fds.frombytes(cmsg_data[:len(cmsg_data) - (len(cmsg_data) % fds.itemsize)])
    except Exception:
        conn.close()
        raise
    if len(fds) != 2:
        conn.close()
        for fd in fds:
            os.close(fd)
        raise RuntimeError("warm attach missing stdio fds")
    text = data.decode("ascii", "strict").strip()
    m_proj = re.fullmatch(r"(project-start|project-video):([0-9a-f]{64})", text)
    m_demo = re.fullmatch(r"(demo-start|demo-video)", text)
    if m_proj:
        mode, digest = m_proj.group(1), m_proj.group(2)
    elif m_demo:
        mode, digest = m_demo.group(1), None
    else:
        conn.close()
        for fd in fds:
            os.close(fd)
        raise RuntimeError("invalid warm attach header")
    in_fd, out_fd = fds[0], fds[1]
    try:
        os.dup2(in_fd, 0)
        os.dup2(out_fd, 1)
    finally:
        os.close(in_fd)
        os.close(out_fd)
    try:
        conn.sendall(b"A")
    except OSError:
        pass
    return mode, digest, conn


def warm_serve(session=interact, prepare=None, idle_ttl=WARM_IDLE_TTL):
    """Boot a 100% clean, app-less HVD, pause at 0% CPU until one project attaches, then dispose."""
    _check_sandbox()
    require(WARM_DIR.is_dir())
    _create_hvd()
    sp.run(["hdc", "start"], stdin=sp.DEVNULL, capture_output=True, timeout=10)
    require(not harmony.devices(hdc))
    for p in (ATTACH_SOCK, READY_MARK):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(ATTACH_SOCK))
    os.chmod(ATTACH_SOCK, 0o600)
    srv.listen(1)
    emu = sp.Popen([BIN, "-start", NAME, "-instancePath", HVD, "-imageRoot", SDK,
                    "-bootMode", "coldboot", "-hdcPort", PORT], cwd="/work",
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    paused = False
    attached = None
    attach_conn = None

    def close_listener():
        nonlocal srv
        if srv is not None:
            try:
                srv.close()
            finally:
                srv = None
        for p in (ATTACH_SOCK, READY_MARK):
            try:
                p.unlink()
            except FileNotFoundError:
                pass

    def poll_attach(wait=0.0):
        nonlocal attached, attach_conn
        if attached is not None or srv is None:
            return False
        got = _accept_warm_attach(srv, wait)
        if got is None:
            return False
        # Strictly single-use: mark attached and unlink socket before reading project bytes.
        try:
            ATTACHED_MARK.write_text("attached\n")
        except OSError:
            pass
        close_listener()
        mode, digest, conn = got
        attach_conn = conn
        if digest is not None:
            project(digest, 0)
        attached = mode
        return True

    clean_exit = False
    try:
        def on_boot_tick(wait=1.0):
            if attached is None:
                if poll_attach(wait):
                    stage("boot")
            elif receive(wait) is not None:
                raise SystemExit(0)

        wait_boot(emu, on_tick=on_boot_tick, allow_power_wake=True)
        if prepare:
            require(bound())
            prepare(command)
        _wait_wms_stable(check_stdin=False, quick=False, on_tick=on_boot_tick)
        if attached is None:
            # Refresh display timeout right before pausing so 12m idle TTL stays under 15m screen timeout.
            if prepare:
                require(bound())
                prepare(command)
            # Verify clean app-less system before entering paused warm standby.
            READY_MARK.write_text("ready\n")
            os.kill(emu.pid, signal.SIGSTOP)
            paused = True
            deadline = time.monotonic() + idle_ttl
            while time.monotonic() < deadline and emu.poll() is None:
                if poll_attach(min(2.0, max(0.1, deadline - time.monotonic()))):
                    break
            if attached is None:
                clean_exit = True
                return
            os.kill(emu.pid, signal.SIGCONT)
            paused = False
            # Wait briefly for HDC loopback to respond after SIGCONT (~0.2-0.5s).
            resumed = False
            for _ in range(30):
                try:
                    if command("shell", "echo", "ok", timeout=3).strip() == b"ok":
                        resumed = True
                        break
                except Exception:
                    try:
                        hdc(["tconn", TARGET], timeout=3)
                    except Exception:
                        pass
                time.sleep(0.25)
            require(resumed)
            if prepare:
                require(bound())
                prepare(command)
        install()
        active_session = session
        if attached in ("project-video", "demo-video"):
            from video_worker import stream as video_stream
            active_session = video_stream
        _launch_and_interact(active_session, prepare, quick=True)
        clean_exit = True
    except SystemExit as exc:
        clean_exit = exc.code in (None, 0)
        raise
    finally:
        close_listener()
        _stop_emulator(emu, paused=paused)
        if attach_conn is not None:
            try:
                if clean_exit:
                    attach_conn.sendall(b"0")
            except OSError:
                pass
            try:
                attach_conn.close()
            except OSError:
                pass


if __name__ == "__main__":
    main()
