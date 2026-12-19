"""Owner-only synthetic rehearsal. No browser parameters, recovery inputs or service credentials."""
from contextlib import contextmanager
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import sys
import time

import rehearsal_peer as peer
from snapshot import canonical, check, digest, private_dir

LIVE = Path("/opt/openclaude/openclaude-v5-selfhost-live")
ROOT = Path(__file__).resolve().parents[2]
STATE = Path("/var/lib/openclaude-v5-selfhost/host-move-lab")
UNIT = "oc-v5-selfhost-synthetic-drill"
BUSY = ("starting","running")
COOLDOWN = 1200


def utc():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


PROFILE = Path("/etc/openclaude/selfhost-pg-backup.env")


def forecast_env():
    # Never source shell text, forward secrets, or accept a path from the profile.
    env = dict(peer.ENV, V5SB_RCLONE="/usr/local/bin/rclone")
    accepted = {"V5SB_FULL_COMPRESS":r"zstd:[1-9][0-9]?",
                "V5SB_R2_CAP_BYTES":r"[1-9][0-9]{0,15}",
                "V5SB_R2_WARN_BYTES":r"[1-9][0-9]{0,15}"}
    for line in PROFILE.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, sep, value = line.partition("=")
        if name in accepted:
            check(sep and name not in env and re.fullmatch(accepted[name],value), "unknown estimate")
            env[name] = value
        elif name not in ("V5SB_OFFSITE", "V5SB_R2_GPG_RECIPIENT"):
            return None
    return env


def capacity():
    # Fixed read-only forecast. Never call precheck/stage/cleanup or rotate a backup.
    try:
        cmd = ["/usr/bin/timeout","--kill-after=3s","40s","/usr/bin/bash",
               ROOT/"scripts/v5-selfhost-pg-backup-r2.sh","capacity"]
        env = forecast_env()
        if env is None:
            return None
        p = sp.run(cmd,env=env,stdin=sp.DEVNULL,capture_output=True,timeout=48)
        if p.returncode not in (0,3):
            return None
        raw = json.loads(p.stdout)
        out = {k:raw[k] for k in ("capBytes","usedBytes","coexistBytes","shortfallBytes")}
        if not all(type(v) is int and 0 <= v < 2**53 for v in out.values()):
            return None
        if (out["capBytes"] > 0 and out["coexistBytes"] >= out["usedBytes"]
                and out["shortfallBytes"] == max(0,out["coexistBytes"]-out["capBytes"])):
            return dict(out,measuredAt=utc())
    except (ValueError,KeyError,TypeError,OSError,sp.SubprocessError):
        pass
    return None


@contextmanager
def locked():
    STATE.mkdir(mode=0o700, exist_ok=True)
    private_dir(STATE)
    fd = os.open(STATE, os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        yield
        os.fsync(fd)
    finally:
        os.close(fd)


def persist(name, value):
    path = STATE/("."+secrets.token_hex(12))
    with path.open("xb") as f:
        f.write(canonical(value))
        f.flush()
        os.fsync(f.fileno())
    os.replace(path,STATE/name)


def empty(configured, release):
    return dict(domain="oc-v5-drill/v1", configured=configured, release=release,
                synthetic=True, canCutover=False, state="idle" if configured else "unconfigured",
                runId=None,runRelease=None,updatedAt=None,phase="none",reason=None,
                evidence=None,capacity=None)


def summary(proof):
    check(proof["servicesStable"] is True and proof["cleaned"] is True
          and proof["canCutover"] is False and len(proof["cases"]) == 4, "incomplete proof")
    for item,name in zip(proof["cases"], peer.CASES):
        missing = 3 if name.endswith("-miss") else 0
        check(item["case"] == name and item["missing"] == missing
              and item["delivered"] == 6-missing and re.fullmatch("[a-f0-9]{64}",item["receipt"]),
              "wrong case result")
    peaks = proof["metrics"]
    check(0 < peaks["peakMiB"] <= 3072 and 0 < peaks["peakTasks"] <= 128
          and peaks["oom"] == 0, "invalid resource report")
    return dict(profiles=2, cases=4, volumes=10, missed=3, sha256=digest(canonical(proof)),
                peakMiB=peaks["peakMiB"], peakTasks=peaks["peakTasks"], oom=0,
                servicesStable=True, cleaned=True)


def current(release, pairing):
    if not pairing or not os.path.lexists(STATE):
        return empty(bool(pairing),release), 0
    private_dir(STATE)
    path = STATE/"latest.json"
    if not path.exists():
        return empty(True,release), 0
    record = json.loads(path.read_bytes())
    started = record["started"]
    if record["binding"] != digest(canonical(pairing)):
        return empty(True,release), started
    data = record["public"]
    check(data["canCutover"] is False and data["synthetic"] is True
          and re.fullmatch("[a-f0-9]{32}",data["runId"]), "corrupt local state")
    data["release"] = release
    if data["state"] == "passed":
        proof = json.loads((STATE/(data["runId"]+".json")).read_bytes())
        check(proof["id"] == data["runId"] and proof["release"] == data["runRelease"]
              and summary(proof) == data["evidence"], "evidence mismatch")
    if data["state"] in BUSY and time.time()-started > 30:
        raw = sp.check_output(["/usr/bin/systemctl","show",UNIT+".service",
                              "-p","LoadState","-p","ActiveState"],env=peer.ENV,timeout=3)
        unit = dict(line.split(b"=",1) for line in raw.splitlines())[b"ActiveState"]
        if unit in (b"inactive",b"failed"):
            data.update(state="interrupted",reason="interrupted")
    return data,started


def write(row, started, pairing):
    row["updatedAt"] = utc()
    persist("latest.json",dict(public=row,started=started,binding=digest(canonical(pairing))))


def launch(token):
    args = ["/usr/bin/systemd-run","--quiet","--collect","--no-block","--unit="+UNIT,
            "-p","WorkingDirectory="+str(ROOT)]
    for setting in ("UMask=0077","PrivateTmp=yes","CPUQuota=140%","CPUWeight=10",
                    "Nice=12","IOWeight=10","MemoryMax=2400M","MemorySwapMax=0",
                    "TasksMax=150","RuntimeMaxSec=1160","TimeoutStopSec=15",
                    "KillMode=control-group","LimitCORE=0"):
        args += ["-p",setting]
    args += ["/usr/bin/python3","-EsB",str(Path(__file__).resolve()),"--worker",token]
    sp.run(args,env=peer.ENV,check=True,timeout=6,stdin=sp.DEVNULL,stdout=sp.DEVNULL)


def start(release, pairing):
    if not pairing:
        return empty(False,release)
    with locked():
        row, started = current(release,pairing)
        now = int(time.time())
        if row["state"] in BUSY or now-started < COOLDOWN:
            return row
        row = empty(True,release)
        row.update(state="starting",phase="precheck",runId=secrets.token_hex(16),runRelease=release)
        write(row,now,pairing)
        # Persist intent before dispatch. A lost reply never causes a second launch.
        launch(row["runId"])
        return row


def worker(release, token, pairing):
    check(pairing and re.fullmatch("[a-f0-9]{32}",token), "missing pairing or token")
    def update(**delta):
        with locked():
            row, started = current(release,pairing)
            check(row["runId"] == token and row["runRelease"] == release and
                  row["state"] == ("starting" if not delta else "running"), "stale worker")
            row.update(state="running")
            row.update(delta)
            write(row, started, pairing)

    update()
    step = "internal"
    def phase(name):
        nonlocal step
        step = name
        update(phase=name)
    try:
        update(capacity=capacity())
        step = "policy"
        check(pairing == peer.policy(), "changed policy")
        step = "resources"
        proof = peer.rehearse(pairing,release,ROOT/"packages/web-react/dist",phase)
        check(pairing == peer.policy() and proof["release"] == release,"stale proof")
        proof.update(id=token,completedAt=utc())
        evidence = summary(proof)
        with locked():
            persist(token+".json",proof)
        update(state="passed",phase="complete",evidence=evidence)
    except Exception as e:
        update(state="failed",reason=step)
        print("Rehearsal declined:",step,type(e).__name__,file=sys.stderr)
        return 1
    return 0


def main(argv):
    os.umask(0o077)
    check(os.getuid() == os.geteuid() == 0 and LIVE.is_symlink() and
          LIVE.resolve(strict=True) == ROOT and ROOT.parent == Path(str(LIVE)[:-5]+"-releases"),
          "live selfhost required")
    release = json.loads((ROOT/".complete").read_bytes())["sourceCommit"]
    check(re.fullmatch("[a-f0-9]{40}",release), "release identity")
    pairing = peer.policy()
    if argv == ["--status"]:
        row = current(release,pairing)[0]
    elif argv == ["--start"]:
        row = start(release,pairing)
    elif len(argv) == 2 and argv[0] == "--worker":
        return worker(release,argv[1],pairing)
    else:
        raise ValueError("invalid operation")
    sys.stdout.buffer.write(canonical(row)+b"\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        print("Synthetic rehearsal controller unavailable", file=sys.stderr)
        sys.exit(1)
