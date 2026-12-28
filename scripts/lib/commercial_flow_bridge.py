"""OCV5-1596. Fenced Flow handoff for the ordinary commercial dual-slot saga.

The trusted controller feeds its admission nonce and v5-commercial-flow-fence.py
before this file on stdin. No test CLI, alternate service, path or forced mode.
The only signal goes to a pinned, idle MainPID. Restart=always lets the service
manager invoke the existing selector *after* a graceful exit, without scheduling
a stop timeout or sending SIGKILL. A failed proof is never a successful release.
"""
import argparse
from datetime import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qsl, unquote, urlsplit

BRIDGE = "openclaude-v5-flow-bridge.service"
LAUNCHER = Path("/opt/openclaude/flow-bridge/run-flow-bridge.sh")
LAUNCHER_SHA = "dc9fc66b4836d0655108d9b892314a4cd75a44c23efd0247484732285f9eb4b7"
ROOT = Path("/opt/openclaude/openclaude-v5-releases")
LINKS = {"A": Path("/opt/openclaude/openclaude-v5"), "B": Path("/opt/openclaude/openclaude-v5-b")}
MASTERS = {"A": "openclaude-v5.service", "B": "openclaude-v5-b.service"}
WORKER_LOG = Path("/var/log/openclaude-v5-flow-bridge.log")
ENV_FILE = Path("/etc/openclaude/commercial-v5.env")
LOCK = Path("/run/openclaude-v5/production-mutation.lock")
BASELINE = LOCK.parent / "flow-bridge-preflight.json"
PROC = Path("/proc")
CGROUP = Path("/sys/fs/cgroup")
PROGRAMS = Path("packages/commercial/flow-bridge")
FILES = ("flow_bridge.py", "project_seal.js", "studio_browser.js", "studio_runner.py")
VERSION = "1.2-flow-pool"
CLEAN_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


class BridgeRefused(RuntimeError):
    """Only fixed reason codes may appear in release logs."""


def require(condition, code):
    if not condition:
        raise BridgeRefused(code)


def trusted(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
            "untrusted-file")
    return path


def bridge_digest(directory):
    """Same framing for the controller's git export and the sealed, mounted slot."""
    h = hashlib.sha256()
    require(directory.resolve(strict=True) == directory.absolute(), "linked-program-directory")
    for name in FILES:
        f = directory / name
        require(not f.is_symlink() and f.is_file(), "invalid-program")
        raw = f.read_bytes()
        if name.endswith(".py"):
            compile(raw, name, "exec")
        h.update(name.encode("ascii") + b"\0" + hashlib.sha256(raw).digest())
    return h.hexdigest()


def validate_release(target):
    release = target.release
    require(re.fullmatch(r"[a-f0-9]{40}", target.sha)
            and re.fullmatch(r"[a-f0-9]{64}", target.digest)
            and release.parent == ROOT and re.fullmatch(r"rel-[a-f0-9]{7,40}-\d{8}-\d{6}", release.name)
            and target.sha.startswith(release.name.split("-")[1])
            and release.resolve(strict=True) == release
            and LINKS[target.slot].is_symlink()
            and LINKS[target.slot].resolve(strict=True) == release, "release-link")
    marker = json.loads(trusted(release / ".complete").read_bytes())
    flavor = json.loads(trusted(release / "flavor.manifest.json").read_bytes())
    require(marker["sourceCommit"] == target.sha == flavor["sourceCommit"]
            and re.fullmatch(r"[a-f0-9]{64}", marker["artifactSha256"])
            and flavor["flavor"] == "commercial" and flavor["deployEnv"] == "prod"
            and flavor["builder"] == "deploy-v5.sh" and socket.gethostname() in flavor["expectedHosts"]
            and str(LINKS[target.slot]) in flavor["expectedRoots"]
            and "openclaude_commercial" in flavor["expectedDbNames"], "release-identity")
    for name in FILES:
        trusted(release / PROGRAMS / name)
    require(bridge_digest(release / PROGRAMS) == target.digest, "program-hash")
    require(hashlib.sha256(trusted(LAUNCHER).read_bytes()).hexdigest() == LAUNCHER_SHA,
            "launcher-changed")


def check_lease(nonce, margin=1):
    require(isinstance(nonce, str) and re.fullmatch(r"[a-f0-9]{32}", nonce), "missing-admission")
    require(trusted(Path(str(LOCK) + ".admission-nonce")).read_text().strip() == nonce,
            "admission-changed")
    meta = json.loads(trusted(Path(str(LOCK) + ".meta")).read_bytes())
    pid = int(meta["remote_pid"])
    require(pid > 1 and meta["schema"] == 1 and meta["mode"] in ("deploy", "abort", "recover", "finalize")
            and meta["started_at"] <= time.time() < meta["started_at"] + meta["ttl"] - margin,
            "invalid-lease")
    owner = PROC / str(pid)
    process = (owner / "stat").read_text().rsplit(")", 1)[1].split()
    require(process[0] not in ("Z", "T", "t", "X", "x") and int(process[1]) > 1
            and (owner / "fd/9").samefile(trusted(LOCK))
            and re.search(r"^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s", (owner / "fdinfo/9").read_text(), re.M),
            "lease-not-held")


def config():
    require(trusted(ENV_FILE).stat().st_mode & 0o777 == 0o600, "unsafe-config")
    values = {}
    for line in ENV_FILE.read_text().splitlines():
        key, _, value = line.removeprefix("export ").partition("=")
        if key in {"DATABASE_URL", "OC_EGRESS_SECRET"}:
            require(key not in values, "ambiguous-config")
            values[key] = value[1:-1] if value[:1] in ("'", '"') and value[0] == value[-1] else value
    uri = urlsplit(values["DATABASE_URL"])
    require(uri.scheme in ("postgres", "postgresql") and uri.hostname and uri.port
            and "," not in uri.hostname and not uri.fragment and values["OC_EGRESS_SECRET"]
            and unquote(uri.username or "") == "openclaude_app"
            and unquote(uri.path) == "/openclaude_commercial", "wrong-database")
    pg = dict(PGHOST=uri.hostname, PGPORT=str(uri.port), PGDATABASE="openclaude_commercial",
              PGUSER="openclaude_app", PGPASSWORD=unquote(uri.password or ""))
    for k, v in parse_qsl(uri.query, keep_blank_values=True):
        require(k in ("sslmode", "application_name", "connect_timeout"), "unexpected-database-option")
        if k == "sslmode":
            pg["PGSSLMODE"] = v
    return pg, values["OC_EGRESS_SECRET"]


def capture(args, env=CLEAN_ENV):
    # Never echo argv, a DB error, application log data or a connection URI.
    return subprocess.run(args, env=env, check=True, timeout=3, text=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL).stdout.strip()


def snapshot(pg):
    # A single local managed worker/credential is the approved configuration.
    # A second online worker would make an unrelated hello insufficient proof.
    sql = """
      SELECT json_build_object(
        'generation', generation, 'phase', phase, 'step', transition_step,
        'active', active_slot, 'candidate', candidate_slot, 'op', operation_id,
        'old', active_release, 'new', candidate_release, 'leader', desired_leader_slot,
        'control', desired_control_slot, 'id', c.id, 'version', c.last_bridge_version,
        'hostname', c.last_hostname_hash, 'seen', extract(epoch from c.last_seen_at),
        'now', extract(epoch from statement_timestamp()),
        'busy', EXISTS(SELECT 1 FROM public.flow_media_jobs
          WHERE status NOT IN ('succeeded','failed','cancelled') OR finished_at IS NULL
             OR (status <> 'succeeded' AND finished_at >= statement_timestamp() - interval '90 seconds')))
      FROM public.deploy_state CROSS JOIN public.flow_bridge_credentials c
      WHERE singleton AND c.revoked_at IS NULL AND current_database()='openclaude_commercial'
        AND current_user='openclaude_app' AND NOT pg_is_in_recovery();
    """
    result = json.loads(capture(["/usr/bin/psql", "-XwqAt", "-v", "ON_ERROR_STOP=1", "-c", sql],
                                dict(CLEAN_ENV, **pg, PGCONNECT_TIMEOUT="2",
                                     PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=1500")))
    require(result["busy"] is False and result["id"] and result["version"] == VERSION
            and result["hostname"] == hashlib.sha256(socket.gethostname().encode()).hexdigest()
            and 0 < result["seen"] <= result["now"], "jobs-active-or-bridge-unproven")
    return result


def check_transition(target, row):
    require(row["generation"] == target.generation and target.generation > 0
            and row["leader"] == row["control"] == target.slot, "wrong-authority")
    expected = {"preflight": ("stable", 0), "refresh": ("finalizing", 6), "rollback": ("aborting", 3)}
    require((row["phase"], row["step"]) == expected[target.action], "wrong-phase")
    if target.action == "preflight":
        require(row["candidate"] is None and row["new"] is None, "pending-candidate")
    else:
        require({row["active"], row["candidate"]} == {"A", "B"}
                and row["op"].startswith(("p3-deploy-bg-rt-joint-flow-", "p3-deploy-bg-joint-flow-")),
                "not-joint-flow")
    forward = target.action == "refresh"
    require(row["candidate" if forward else "active"] == target.slot and
            row["new" if forward else "old"] == str(target.release), "wrong-target")


def unit(name):
    props = "LoadState,ActiveState,SubState,MainPID,InvocationID,ControlGroup,ExecStart,Restart,KillMode"
    text = capture(["/usr/bin/systemctl", "show", name, "--property=" + props])
    info = dict(line.split("=", 1) for line in text.splitlines() if "=" in line)
    require(info["LoadState"] == "loaded", "unit-unloaded")
    return info


def readiness(slot, secret):
    c = http.client.HTTPConnection("127.0.0.1", {"A": 18896, "B": 18897}[slot], timeout=2)
    try:
        c.request("GET", "/internal/v5/cutover-readiness", headers={"x-oc-egress-secret": secret})
        response = c.getresponse()
        require(response.status == 200, "readiness-unavailable")
        body = json.loads(response.read(65536))
    finally:
        c.close()
    # activeMuse also contains FlowHub.activeJobCount(), beyond HTTP in-flight.
    counts = [body["activeFlow"], body["activeMuse"], body["inFlightByKind"]["flow"]]
    require(body["ok"] is True and body["slot"] == slot and body["inFlightTrackerV2"] is True
            and all(type(n) is int and n == 0 for n in counts), "busy-master")
    return body


def check_masters(target, secret):
    active = []
    for slot, name in MASTERS.items():
        status = unit(name)
        if status["ActiveState"] == "inactive" and status["MainPID"] == "0":
            continue
        require(status["ActiveState"] == "active" and status["SubState"] == "running"
                and int(status["MainPID"]) > 1, "uncertain-master")
        active.append(slot)
        rd = readiness(slot, secret)
        if slot == target.slot:
            cwd = PROC / status["MainPID"] / "cwd"
            require(cwd.resolve(strict=True) == target.release and rd["vipOwner"] is True
                    and rd["role"] == "leader", "master-not-serving")
        else:
            require(rd["vipOwner"] is False and target.action != "rollback", "peer-active-on-rollback")
    require(target.slot in active, "inactive-master")
    # The installed launcher uses B -nt A when both slots are active.
    if target.action == "refresh" and len(active) == 2:
        selected = "B" if LINKS["B"].stat().st_mtime_ns > LINKS["A"].stat().st_mtime_ns else "A"
        require(selected == target.slot, "launcher-would-select-peer")


def worker():
    info = unit(BRIDGE)
    require(info["Restart"] == "always" and info["KillMode"] == "control-group"
            and info["ExecStart"].startswith("{ path=" + str(LAUNCHER) + " ;")
            and info["ControlGroup"] == "/system.slice/" + BRIDGE,
            "unexpected-service")
    require(info["ActiveState"] == "active" and info["SubState"] == "running"
            and re.fullmatch("[0-9a-f]{32}", info["InvocationID"]) and int(info["MainPID"]) > 1,
            "worker-not-running")
    pid = int(info["MainPID"])
    proc = PROC / str(pid)
    argv = (proc / "cmdline").read_bytes().decode().rstrip("\0").split("\0")
    require(argv[0] == "/usr/bin/python3" and argv[2] == "run" and argv.count("--server") == 1
            and argv[argv.index("--server") + 1] == "http://127.0.0.1:80"
            and (proc / "exe").samefile("/usr/bin/python3")
            and (proc / "fd/2").samefile(WORKER_LOG), "unexpected-command")
    slot = next((s for s, link in LINKS.items() if argv[1] == str(link / PROGRAMS / "flow_bridge.py")), None)
    require(slot, "wrong-worker-slot")
    tids = list((proc / "task").iterdir())
    require(tids and all(not (t / "children").read_text().strip() for t in tids), "busy-children")
    group = CGROUP / info["ControlGroup"].lstrip("/")
    require((group / "cgroup.procs").read_text().split() == [str(pid)]
            and not any(child.is_dir() for child in group.iterdir()), "busy-service")
    return {"pid": pid, "invocation": info["InvocationID"], "slot": slot}


def master_log(slot):
    return Path("/var/log") / (MASTERS[slot].removesuffix(".service") + ".log")


def cursor(path):
    data = path.stat()
    require(stat.S_ISREG(data.st_mode) and not path.is_symlink(), "non-regular-log")
    return [data.st_dev, data.st_ino, data.st_size]


def delta(path, mark):
    with path.open("rb") as handle:
        data = os.fstat(handle.fileno())
        if mark[:2] != [data.st_dev, data.st_ino] or mark[2] > data.st_size:
            return []  # Rotation cannot be mistaken for post-signal evidence.
        handle.seek(max(mark[2], data.st_size - 2**20))
        return handle.read(2**20).splitlines()


def hello(target, mark, row):
    # DB last_seen_at only changes on hello. Also require both the target
    # master's event (not its peer) and the local worker's registration.
    if row["id"] != mark["id"] or row["seen"] <= mark["now"]:
        return False
    # 1705 starts on a four-wide bridge. Its rollback must prove four too;
    # the historical one-wide target keeps its original, stricter log format.
    previous_pool = target.sha == "39bec9f0916edf1cec6478b2508f9301fa9dab86"
    if previous_pool:
        require(target.slot == "B" and target.action in ("preflight", "rollback")
                and target.digest == "92b2d3b58c94097c382dd346f652fcca856dc806712a5fdee42181ecdb7b1759",
                "wrong-pool-predecessor")
    width = 4 if target.action == "refresh" or previous_pool else 1
    profile = rb" INFO registered; profiles=[1-9][0-9]*" + (rb", capacity=4" if width == 4 else b"") + rb"$"
    if not any(re.search(profile, line) for line in delta(WORKER_LOG, mark["workerLog"])):
        return False
    for line in reversed(delta(master_log(target.slot), mark["masterLog"])):
        if b"flow_bridge_hello" not in line:
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("msg") == "flow_bridge_hello":
            registered = datetime.fromisoformat(event["ts"].replace("Z", "+00:00"))
            return (event.get("credentialId") == row["id"] and event.get("bridgeVersion") == VERSION
                    and registered.tzinfo and abs(registered.timestamp() - row["seen"]) < 3.0
                    and event.get("maxConcurrency") == width)
    return False


def proof(target, current, row):
    return dict(process=current, generation=target.generation, op=row["op"], slot=target.slot,
                sha=target.sha, digest=target.digest, release=str(target.release),
                masterLog=cursor(master_log(target.slot)), workerLog=cursor(WORKER_LOG),
                now=row["now"], seen=row["seen"], id=row["id"])


def save_receipt(result):
    fd, name = tempfile.mkstemp(dir=BASELINE.parent, prefix="flow-preflight.")
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(result, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, BASELINE)
    finally:
        Path(name).unlink(missing_ok=True)


def same_release(receipt, target):
    return (receipt["sha"] == target.sha and receipt["digest"] == target.digest
            and receipt["slot"] == target.slot and receipt["release"] == str(target.release))


def check_source(receipt, before, slot, release):
    require(receipt["slot"] == before["slot"] == slot and receipt["release"] == release,
            "source-slot-changed")
    validate_release(argparse.Namespace(slot=slot, release=Path(release), sha=receipt["sha"],
                                        digest=receipt["digest"]))


def replay_or_source(target, before, row, journal):
    """Only a recorded predecessor may receive a signal, at most once per leg."""
    old = journal["preflight"]
    require(old["id"] == row["id"] and old["slot"] == row["active"]
            and old["release"] == row["old"]
            and old["generation"] in (target.generation, target.generation - 1),
            "wrong-preflight")
    prior = journal.get(target.action)
    if prior:
        request = prior["request"]
        require(same_release(request, target) and request["generation"] == target.generation
                and request["op"] == row["op"] and request["id"] == row["id"]
                and before["slot"] == target.slot and before["pid"] != request["process"]["pid"]
                and before["invocation"] != request["process"]["invocation"],
                "handoff-unresolved")
        verified = prior.get("verified")
        if verified:
            # last_seen_at is only written on hello. It need not be recent, but
            # must equal the hello previously proven for this exact invocation,
            # or both logs must prove a subsequent registration to this slot.
            require(verified["process"] == before and
                    (row["seen"] == verified["seen"] or hello(target, verified, row)),
                    "receipt-invalidated")
        else:
            # Crash after TERM: only a positively attested replacement can be
            # adopted. Never repeat the signal when its disposition is unknown.
            require(prior.get("observed", before) == before and hello(target, request, row),
                    "unconfirmed-replacement")
        return "verified"
    if target.action == "refresh":
        require(old["process"] == before and old["generation"] + 1 == target.generation,
                "unknown-predecessor")
        check_source(old, before, row["active"], row["old"])
        return None
    require(same_release(old, target), "wrong-rollback-target")
    forward = journal.get("refresh")
    if not forward:
        require(old["process"] == before
                and (old["seen"] == row["seen"] or hello(target, old, row)),
                "unknown-original-worker")
        return "original-worker"
    source = forward["request"]
    require(source["generation"] == target.generation and source["op"] == row["op"]
            and source["id"] == row["id"] and forward.get("observed") == before,
            "unknown-candidate")
    check_source(source, before, row["candidate"], row["new"])
    return None


def graceful_signal(before, nonce, rail, journal):
    # A cmdline/identity recheck alone would not protect against pid reuse.
    fd = os.pidfd_open(before["pid"])
    try:
        require(worker() == before, "changed-before-signal")
        rail.assert_held(min_seconds=19)
        check_lease(nonce, 27)
        # Leave no pending signal on a failed idle/lease check. The journal is
        # atomically written under /run before this single irreversible step.
        save_receipt(journal)
        signal.pidfd_send_signal(fd, signal.SIGTERM)
    finally:
        os.close(fd)


def handoff(target, pg, secret, nonce, fence):
    check_lease(nonce, 30)
    validate_release(target)
    check_transition(target, snapshot(pg))
    check_masters(target, secret)
    before = worker()
    with fence(pg) as rail:
        # Revalidate the slot and both authorities after blocking new INSERTs.
        row = snapshot(pg)
        check_transition(target, row)
        check_masters(target, secret)
        require(worker() == before, "worker-changed")
        validate_release(target)
        check_lease(nonce, 28)
        rail.assert_held()
        mark = proof(target, before, row)
        if target.action == "preflight":
            require(before["slot"] == target.slot, "wrong-start-slot")
            save_receipt({"preflight": mark})
            return before, "preflight"
        journal = json.loads(trusted(BASELINE).read_bytes())
        outcome = replay_or_source(target, before, row, journal)
        if outcome:
            require(worker() == before, "worker-changed")
            if outcome == "verified":
                journal[target.action].update(verified=mark, observed=before)
                save_receipt(journal)
            return before, outcome
        attempt = journal[target.action] = {"request": mark}
        graceful_signal(before, nonce, rail, journal)
        # No signal retries, no force-stop, no replay. A missing handshake,
        # transient slot switch or busy worker cannot turn into a success.
        while rail.remaining() > 0.6:
            check_lease(nonce)
            service = unit(BRIDGE)
            if (service["ActiveState"] == "active" and service["SubState"] == "running"
                    and service["InvocationID"] != before["invocation"]):
                # Type=simple can report active before the launcher execs
                # Python. Don't treat its transient argv as a ready worker.
                fresh = snapshot(pg)
                check_transition(target, fresh)
                if not (PROC / service["MainPID"] / "exe").samefile("/usr/bin/python3"):
                    time.sleep(0.1)
                    continue
                if "observed" not in attempt:
                    current = worker()
                    require(current["slot"] == target.slot and current["pid"] != before["pid"]
                            and current["invocation"] == service["InvocationID"], "wrong-replacement")
                    attempt["observed"] = current
                    save_receipt(journal)
                if hello(target, mark, fresh):
                    validate_release(target)
                    check_masters(target, secret)
                    current = attempt["observed"]
                    require(worker() == current, "unstable-worker")
                    rail.assert_held()
                    check_lease(nonce)
                    attempt["verified"] = proof(target, current, fresh)
                    save_receipt(journal)
                    return current, "verified"
            time.sleep(0.2)
        raise BridgeRefused("registration-timeout")


def commercial_main(argv):
    if len(argv) == 2 and argv[0] == "digest":
        print(bridge_digest(Path(argv[1])))
        return
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("action", choices=("preflight", "refresh", "rollback"))
    parser.add_argument("--slot", required=True, choices=("A", "B"))
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--digest", required=True)
    parser.add_argument("--generation", type=int, required=True)
    args = parser.parse_args(argv)
    require(os.geteuid() == 0 and socket.gethostname() in ("kl-mirror", "ser135234097086")
            and not Path("/.dockerenv").exists(), "not-production-host")
    nonce = globals().get("FLOW_ADMISSION_NONCE")
    check_lease(nonce, 30)
    pg, secret = config()
    fence = globals().get("flow_admission_fence")
    require(callable(fence), "missing-flow-fence")
    result, outcome = handoff(args, pg, secret, nonce, fence)
    print(json.dumps(dict(result, action=args.action, outcome=outcome, sourceCommit=args.sha,
                          digest=args.digest, generation=args.generation, bridgeVersion=VERSION),
                     separators=(",", ":")))


if __name__ == "__main__":
    try:
        commercial_main(sys.argv[1:])
    except Exception as error:
        # No raw subprocess, config, credential or request information on either stream.
        reason = str(error) if isinstance(error, BridgeRefused) else type(error).__name__
        sys.exit("commercial Flow handoff rejected: " + reason)
