#!/usr/bin/env python3
"""Pin this selfhost's current V5 Quick Tunnel for first-party system cards.

Default: read-only verification. Publish with --apply https://<current-host>.
No change to COMMERCIAL_BASE_URL, login, operation permissions or running services.
A new cloudflared invocation always needs its own explicit pin.
"""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

UNIT = "cloudflared-v5-selfhost.service"
ROOT = Path("/run/openclaude-v5-selfhost")
PIN = ROOT / "confirmation-origin.json"
INVOCATION = Path("/run/systemd/units/invocation:" + UNIT)
METRICS = 20241


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def current_service():
    raw = subprocess.check_output(
        ["systemctl", "show", UNIT, "-p", "ActiveState", "-p", "MainPID", "-p", "InvocationID"],
        text=True,
    )
    service = dict(line.split("=", 1) for line in raw.splitlines())
    pid = int(service["MainPID"])
    invocation = service["InvocationID"]
    require(service["ActiveState"] == "active" and pid > 1, "personal tunnel is not running")
    require(re.fullmatch(r"[a-f0-9]{32}", invocation) and os.readlink(INVOCATION) == invocation,
            "unverified systemd invocation")
    proc = Path("/proc") / str(pid)
    require(os.readlink(proc / "exe") == "/usr/local/bin/cloudflared" and
            (proc / "cmdline").read_bytes().split(b"\0")[1:] == [
                b"tunnel", b"--no-autoupdate", b"--url", b"http://127.0.0.1:18790", b""],
            "not the selfhost V5 front door")
    listeners = subprocess.check_output(
        ["ss", "-H", "-ltnp", "sport = :" + str(METRICS)], text=True
    ).splitlines()
    require(len(listeners) == 1 and listeners[0].split()[3] == f"127.0.0.1:{METRICS}" and
            f"pid={pid}," in listeners[0], "metrics listener not owned by the active V5 tunnel")
    return invocation


def checked_origin():
    invocation = current_service()
    conn = http.client.HTTPConnection("127.0.0.1", METRICS, timeout=3)
    try:
        conn.request("GET", "/quicktunnel")
        response = conn.getresponse()
        require(response.status == 200, "tunnel hostname unavailable")
        host = json.loads(response.read(1024))["hostname"]
    finally:
        conn.close()
    require(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com", host),
            "unexpected Quick Tunnel hostname")
    require(current_service() == invocation, "tunnel changed, nothing pinned")
    return {"invocation": invocation, "origin": "https://" + host}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("--apply", metavar="EXACT_HTTPS_ORIGIN")
    choice.add_argument("--remove", action="store_true")
    args = parser.parse_args()
    parent = ROOT.lstat()
    require(os.geteuid() == 0 and stat.S_ISDIR(parent.st_mode) and parent.st_uid == 0 and
            stat.S_IMODE(parent.st_mode) == 0o700, "private personal host directory required")
    if args.remove:
        PIN.unlink(missing_ok=True)
        print("Removed personal confirmation origin")
        return
    pin = checked_origin()
    if args.apply is None:
        print("Verified (read-only):", pin["origin"])
        return
    require(args.apply == pin["origin"], "requested origin is not the active personal tunnel")
    with tempfile.NamedTemporaryFile("w", dir=ROOT, delete=False) as output:
        tmp = Path(output.name)
        try:
            json.dump(pin, output)
            output.flush()
            os.fsync(output.fileno())
            require(current_service() == pin["invocation"], "tunnel changed, nothing pinned")
            os.replace(tmp, PIN)
        finally:
            tmp.unlink(missing_ok=True)
    print("Pinned selfhost confirmation origin:", pin["origin"])


if __name__ == "__main__":
    main()
