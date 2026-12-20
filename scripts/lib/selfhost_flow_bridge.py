#!/usr/bin/env python3
"""Post-committed graceful restart for the personal selfhost Google Flow bridge (OCV5-1476).

Called by scripts/deploy-v5-selfhost.sh after cutover commits (including rollback),
under the selfhost deploy lock, as a non-blocking companion step (warn-only, never
triggers rollback).

Safety guarantees:
  - Strictly scoped to openclaude-v5-selfhost-flow-bridge.service (never touches
    openclaude-v5-commercial-flow-bridge.service or any commercial unit/DB).
  - Hashes only runtime files under packages/commercial/flow-bridge/ (excluding
    tests/ and docs) and compares against the systemd InvocationID-bound receipt
    so unchanged deploys skip in milliseconds without DB calls or restarts.
  - Never starts a stopped/disabled/uninstalled service.
  - Checks both PostgreSQL flow_media_jobs active rows (read-only, zero secrets
    in argv) and live Linux child PIDs before restarting; waits within a bounded
    drain window and defers safely (never force-kills paid in-flight jobs).
  - Verifies Python syntax in memory (no __pycache__ written into sealed live
    releases) before restarting, and requires active+running with a new systemd
    InvocationID plus fresh master flow_bridge_credentials.last_seen_at before
    recording the new hash receipt.
"""
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, unquote, urlsplit

SELFHOST_UNIT = "openclaude-v5-selfhost-flow-bridge.service"
BRIDGE_REL_DIR = Path("packages/commercial/flow-bridge")
RUNTIME_SUFFIXES = frozenset({".py", ".js", ".mjs", ".cjs", ".json"})
SKIP_DIRS = frozenset({"tests", "__pycache__"})
FORBIDDEN_EXEC_MARKERS = ("state-commercial", "claudeai.chat", "commercial-flow-bridge")
DEFAULT_STATE_FILE = Path("/var/lib/openclaude-v5-selfhost/flow-bridge-state.json")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
INVOCATION_RE = re.compile(r"^[0-9a-f]{32}$")


@dataclass(frozen=True)
class UnitStatus:
    load_state: str
    active_state: str
    sub_state: str
    main_pid: int
    invocation_id: str
    exec_start: str

    @property
    def is_running(self) -> bool:
        return (
            self.load_state == "loaded"
            and self.active_state == "active"
            and self.sub_state == "running"
            and self.main_pid > 0
            and bool(INVOCATION_RE.fullmatch(self.invocation_id))
        )


def _positive_int_env(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    if not raw.isdigit():
        return default
    return max(lo, min(hi, int(raw)))


def _is_runtime_file(rel: Path) -> bool:
    if any(part in SKIP_DIRS or part.startswith(".") for part in rel.parts):
        return False
    name = rel.name
    if name.startswith("test_") or ".test." in name or ".node-test." in name:
        return False
    return rel.suffix.lower() in RUNTIME_SUFFIXES


def compute_bridge_hash(bridge_dir: Path) -> str:
    """Compute a deterministic SHA-256 over runtime files in packages/commercial/flow-bridge."""
    if not bridge_dir.is_dir() or bridge_dir.is_symlink():
        raise ValueError(f"invalid flow-bridge directory: {bridge_dir}")
    entry = bridge_dir / "flow_bridge.py"
    if not entry.is_file() or entry.is_symlink():
        raise ValueError(f"missing flow_bridge.py under {bridge_dir}")

    digest = hashlib.sha256()
    included = 0
    for root, dirs, files in os.walk(bridge_dir, followlinks=False):
        root_path = Path(root)
        kept_dirs = []
        for d in sorted(dirs):
            if d in SKIP_DIRS or d.startswith("."):
                continue
            dp = root_path / d
            if dp.is_symlink():
                raise ValueError(f"symlink forbidden in flow-bridge runtime tree: {dp}")
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in sorted(files):
            fp = root_path / fname
            rel = fp.relative_to(bridge_dir)
            if not _is_runtime_file(rel):
                continue
            if fp.is_symlink() or not fp.is_file():
                raise ValueError(f"non-regular runtime file in flow-bridge: {fp}")
            file_hash = hashlib.sha256(fp.read_bytes()).digest()
            digest.update(rel.as_posix().encode("utf-8") + b"\0" + file_hash)
            included += 1

    if included == 0:
        raise ValueError(f"no runtime files found under {bridge_dir}")
    return digest.hexdigest()


def verify_python_syntax(bridge_dir: Path) -> None:
    """In-memory syntax check for all runtime .py files without creating __pycache__."""
    for root, dirs, files in os.walk(bridge_dir, followlinks=False):
        root_path = Path(root)
        dirs[:] = [d for d in sorted(dirs) if d not in SKIP_DIRS and not d.startswith(".")]
        for fname in sorted(files):
            fp = root_path / fname
            rel = fp.relative_to(bridge_dir)
            if rel.suffix.lower() == ".py" and _is_runtime_file(rel):
                compile(fp.read_text(encoding="utf-8"), str(fp), "exec")


def parse_database_url_env(env_file: Path) -> dict[str, str]:
    """Read DATABASE_URL from env_file and translate to PG* env vars (zero secrets in argv)."""
    if not env_file.is_file() or env_file.is_symlink():
        raise ValueError(f"unreadable env file: {env_file}")
    raw = ""
    for line in env_file.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped.startswith("#") or not stripped:
            continue
        if stripped.startswith("export "):
            stripped = stripped[7:].lstrip()
        if stripped.startswith("DATABASE_URL="):
            raw = stripped.split("=", 1)[1].strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ('"', "'"):
        raw = raw[1:-1]
    if not raw:
        raise ValueError(f"DATABASE_URL missing in {env_file}")

    parsed = urlsplit(raw)
    if parsed.scheme not in ("postgres", "postgresql") or not parsed.hostname:
        raise ValueError("unsupported DATABASE_URL scheme or missing host")
    dbname = unquote(parsed.path.lstrip("/"))
    if not dbname:
        raise ValueError("DATABASE_URL missing database name")

    pg_env = {
        "PGHOST": parsed.hostname,
        "PGPORT": str(parsed.port or 5432),
        "PGDATABASE": dbname,
        "PGCONNECT_TIMEOUT": "5",
        "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=5000",
    }
    if parsed.username is not None:
        pg_env["PGUSER"] = unquote(parsed.username)
    if parsed.password is not None:
        pg_env["PGPASSWORD"] = unquote(parsed.password)
    qs = parse_qs(parsed.query)
    if "sslmode" in qs and qs["sslmode"]:
        pg_env["PGSSLMODE"] = qs["sslmode"][0]
    return pg_env


def read_state(state_file: Path, unit: str) -> dict | None:
    if state_file.is_symlink() or not state_file.is_file():
        return None
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    if (
        data.get("version") != 1
        or data.get("unit") != unit
        or not isinstance(data.get("pid"), int)
        or data["pid"] <= 0
        or not isinstance(data.get("invocationId"), str)
        or not INVOCATION_RE.fullmatch(data["invocationId"])
        or not isinstance(data.get("hash"), str)
        or not HEX64_RE.fullmatch(data["hash"])
    ):
        return None
    return data


def _fsync_path(path: Path) -> None:
    flags = os.O_RDONLY | (getattr(os, "O_DIRECTORY", 0) if path.is_dir() else 0)
    fd = os.open(path, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_state_atomic(state_file: Path, payload: dict) -> None:
    parent = state_file.parent
    if parent.is_symlink() or state_file.is_symlink():
        raise ValueError(f"refusing symlink state path: {state_file}")
    parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    if parent.is_symlink():
        raise ValueError(f"refusing symlink state dir: {parent}")
    text = json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{state_file.name}.tmp.", dir=parent)
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o644)
        os.replace(tmp, state_file)
        _fsync_path(parent)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def inspect_unit(unit: str) -> UnitStatus:
    props = (
        "LoadState",
        "ActiveState",
        "SubState",
        "MainPID",
        "InvocationID",
        "ExecStart",
    )
    cmd = ["systemctl", "show", unit]
    for prop in props:
        cmd.extend(["-p", prop])
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"systemctl show {unit} failed (rc={res.returncode})")
    vals: dict[str, str] = {}
    for line in res.stdout.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip()
    raw_pid = vals.get("MainPID", "0")
    pid = int(raw_pid) if raw_pid.isdigit() else 0
    return UnitStatus(
        load_state=vals.get("LoadState", ""),
        active_state=vals.get("ActiveState", ""),
        sub_state=vals.get("SubState", ""),
        main_pid=pid,
        invocation_id=vals.get("InvocationID", ""),
        exec_start=vals.get("ExecStart", ""),
    )


def validate_selfhost_exec_start(unit: str, exec_start: str) -> None:
    if unit != SELFHOST_UNIT:
        raise ValueError(f"refusing non-selfhost unit: {unit}")
    low = exec_start.lower()
    if any(marker in low for marker in FORBIDDEN_EXEC_MARKERS):
        raise ValueError("refusing commercial flow-bridge unit configuration")
    if "openclaude-v5-selfhost-live" not in exec_start or "flow_bridge.py" not in exec_start:
        raise ValueError("unexpected flow-bridge ExecStart (not bound to openclaude-v5-selfhost-live)")


def list_child_pids(pid: int, proc_root: Path = Path("/proc")) -> list[int]:
    """Read Linux direct child PIDs for pid via /proc/<pid>/task/*/children."""
    if pid <= 0:
        return []
    task_dir = proc_root / str(pid) / "task"
    if not task_dir.is_dir():
        return []
    children: set[int] = set()
    try:
        for tid_dir in task_dir.iterdir():
            cfile = tid_dir / "children"
            try:
                text = cfile.read_text(encoding="utf-8").strip()
            except OSError:
                continue
            for token in text.split():
                if token.isdigit():
                    children.add(int(token))
    except OSError:
        return []
    return sorted(children)


def run_psql_query(pg_env: dict[str, str], sql: str) -> str | None:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LC_ALL": "C",
        **pg_env,
    }
    try:
        res = subprocess.run(
            ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-c", sql],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    return res.stdout.strip()


def query_active_flow_jobs(pg_env: dict[str, str]) -> int | None:
    sql = (
        "SELECT CASE "
        "WHEN to_regclass('public.flow_media_jobs') IS NULL THEN 0 "
        "ELSE (SELECT count(*)::int FROM flow_media_jobs "
        "WHERE status IN ('queued','dispatched','running')) "
        "END;"
    )
    out = run_psql_query(pg_env, sql)
    if out is None or not out.isdigit():
        return None
    return int(out)


def query_hello_baseline(pg_env: dict[str, str]) -> tuple[bool, float, int] | None:
    sql = (
        "SELECT "
        "CASE WHEN to_regclass('public.flow_bridge_credentials') IS NULL THEN 0 ELSE 1 END, "
        "EXTRACT(EPOCH FROM clock_timestamp())::text, "
        "CASE WHEN to_regclass('public.flow_bridge_credentials') IS NULL THEN 0 "
        "ELSE (SELECT count(*)::int FROM flow_bridge_credentials WHERE revoked_at IS NULL) END;"
    )
    out = run_psql_query(pg_env, sql)
    if not out:
        return None
    parts = out.split("|")
    if len(parts) != 3 or parts[0] not in ("0", "1") or not parts[2].isdigit():
        return None
    try:
        epoch = float(parts[1])
    except ValueError:
        return None
    return (parts[0] == "1", epoch, int(parts[2]))


def query_hello_seen_since(pg_env: dict[str, str], since_epoch: float) -> bool:
    # since_epoch is a validated float from PostgreSQL clock_timestamp().
    sql = (
        "SELECT CASE WHEN EXISTS ("
        "SELECT 1 FROM flow_bridge_credentials "
        "WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL "
        f"AND EXTRACT(EPOCH FROM last_seen_at) >= {since_epoch:.6f}"
        ") THEN 1 ELSE 0 END;"
    )
    return run_psql_query(pg_env, sql) == "1"


def restart_unit(unit: str, timeout_sec: int = 60) -> bool:
    if unit != SELFHOST_UNIT:
        raise ValueError(f"refusing non-selfhost unit: {unit}")
    try:
        res = subprocess.run(
            ["systemctl", "restart", unit],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return res.returncode == 0


def reconcile_flow_bridge(
    release: Path,
    live_link: Path,
    env_file: Path,
    *,
    state_file: Path = DEFAULT_STATE_FILE,
    unit: str = SELFHOST_UNIT,
    drain_timeout_sec: int | None = None,
    poll_sec: int | None = None,
    verify_timeout_sec: int | None = None,
    force_restart: bool | None = None,
    # Dependency-injection hooks for deterministic offline tests.
    unit_inspector=inspect_unit,
    unit_restarter=restart_unit,
    active_jobs_fn=query_active_flow_jobs,
    child_pids_fn=list_child_pids,
    hello_baseline_fn=query_hello_baseline,
    hello_seen_fn=query_hello_seen_since,
    sleep_fn=time.sleep,
    monotonic_fn=time.monotonic,
    now_iso_fn=lambda: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    log_fn=print,
) -> tuple[int, str]:
    """Reconcile running personal flow-bridge against the committed live release.

    Returns (exit_code, outcome_tag). Exit code 0 covers skip/defer/success;
    non-zero signals a warning condition (caller logs warning without rollback).
    """
    if unit != SELFHOST_UNIT:
        log_fn(f"flow-bridge: refusing non-selfhost unit {unit}")
        return (1, "refused:unit")

    try:
        resolved_rel = release.resolve(strict=True)
        resolved_live = live_link.resolve(strict=True)
    except OSError as exc:
        log_fn(f"flow-bridge: cannot resolve release/live ({exc})")
        return (1, "failed:path")

    if resolved_live != resolved_rel:
        log_fn(
            f"flow-bridge: skip (live moved to {resolved_live.name}, expected {resolved_rel.name})"
        )
        return (0, "skipped:live-moved")

    bridge_dir = resolved_rel / BRIDGE_REL_DIR
    if not (bridge_dir / "flow_bridge.py").is_file():
        log_fn(f"flow-bridge: skip (no flow-bridge runtime in {resolved_rel.name})")
        return (0, "skipped:missing-source")

    try:
        target_hash = compute_bridge_hash(bridge_dir)
    except (OSError, ValueError) as exc:
        log_fn(f"flow-bridge: failed to hash runtime files ({exc})")
        return (1, "failed:hash")

    try:
        cur = unit_inspector(unit)
    except Exception as exc:
        log_fn(f"flow-bridge: failed to inspect unit {unit} ({exc})")
        return (1, "failed:inspect")

    if not cur.is_running:
        log_fn(
            f"flow-bridge: skip (unit not active: load={cur.load_state} active={cur.active_state} sub={cur.sub_state})"
        )
        return (0, "skipped:inactive")

    try:
        validate_selfhost_exec_start(unit, cur.exec_start)
    except ValueError as exc:
        log_fn(f"flow-bridge: {exc}")
        return (1, "refused:exec")

    if force_restart is None:
        force_restart = os.environ.get("OC_V5_FORCE_RESTART_FLOW_BRIDGE", "0") == "1"

    prev_state = read_state(state_file, unit)
    if (
        not force_restart
        and prev_state is not None
        and prev_state["invocationId"] == cur.invocation_id
        and prev_state["pid"] == cur.main_pid
        and prev_state["hash"] == target_hash
    ):
        log_fn(
            f"flow-bridge: skip-unchanged hash={target_hash[:12]} pid={cur.main_pid} inv={cur.invocation_id[:12]}"
        )
        return (0, "skipped:hash_match")

    if force_restart:
        reason = "forced"
    elif prev_state is None:
        reason = "no_state"
    elif prev_state["hash"] != target_hash:
        reason = "hash_changed"
    else:
        reason = "invocation_changed"

    old_hash_short = prev_state["hash"][:12] if prev_state else "none"

    try:
        verify_python_syntax(bridge_dir)
    except (OSError, SyntaxError, ValueError) as exc:
        log_fn(f"flow-bridge: syntax check failed for {resolved_rel.name}; keeping running worker ({exc})")
        return (1, "failed:syntax")

    try:
        pg_env = parse_database_url_env(env_file)
    except (OSError, ValueError) as exc:
        log_fn(f"flow-bridge: cannot read DATABASE_URL from {env_file} ({exc})")
        return (1, "failed:env")

    if drain_timeout_sec is None:
        drain_timeout_sec = _positive_int_env("OC_V5_FLOW_BRIDGE_DRAIN_SEC", 90, 0, 600)
    if poll_sec is None:
        poll_sec = _positive_int_env("OC_V5_FLOW_BRIDGE_POLL_SEC", 3, 1, 30)
    if verify_timeout_sec is None:
        verify_timeout_sec = _positive_int_env("OC_V5_FLOW_BRIDGE_VERIFY_SEC", 30, 1, 120)

    drain_start = monotonic_fn()
    drain_deadline = drain_start + drain_timeout_sec
    last_db_active: int | None = None
    last_children: list[int] = []
    announced_wait = False

    while True:
        try:
            if live_link.resolve(strict=True) != resolved_rel:
                log_fn("flow-bridge: skip (live symlink changed during drain)")
                return (0, "skipped:live-moved")
        except OSError:
            return (1, "failed:path")

        try:
            cur = unit_inspector(unit)
        except Exception as exc:
            log_fn(f"flow-bridge: failed to re-inspect unit during drain ({exc})")
            return (1, "failed:inspect")
        if not cur.is_running:
            log_fn(f"flow-bridge: skip (unit stopped during drain: active={cur.active_state})")
            return (0, "skipped:inactive")

        last_db_active = active_jobs_fn(pg_env)
        last_children = child_pids_fn(cur.main_pid)
        if last_db_active == 0 and len(last_children) == 0:
            break

        now_m = monotonic_fn()
        if now_m >= drain_deadline:
            waited = int(round(now_m - drain_start))
            if last_db_active is None:
                log_fn(
                    f"⚠ flow-bridge: unable to query flow_media_jobs after {waited}s "
                    f"(children={len(last_children)}); deferred restart fail-closed (reason={reason} target={target_hash[:12]})"
                )
                return (1, "failed:db-check")
            log_fn(
                f"⚠ flow-bridge: busy after {waited}s (db_active={last_db_active} children={len(last_children)}); "
                f"deferred restart without interrupting active jobs (reason={reason} target={target_hash[:12]})"
            )
            return (0, "deferred:busy")

        if not announced_wait:
            db_label = "unknown" if last_db_active is None else str(last_db_active)
            log_fn(
                f"flow-bridge: waiting for idle before graceful restart "
                f"(reason={reason} db_active={db_label} children={len(last_children)} max={drain_timeout_sec}s)"
            )
            announced_wait = True
        sleep_fn(min(poll_sec, max(0.0, drain_deadline - now_m)))

    old_pid = cur.main_pid
    old_inv = cur.invocation_id

    baseline = hello_baseline_fn(pg_env)
    if baseline is None:
        log_fn("flow-bridge: failed to read PostgreSQL hello baseline; aborting restart")
        return (1, "failed:baseline")
    has_creds_table, pre_epoch, active_cred_count = baseline
    require_hello = has_creds_table and active_cred_count > 0

    if not unit_restarter(unit):
        log_fn(f"flow-bridge: systemctl restart {unit} failed")
        return (1, "failed:restart")

    verify_deadline = monotonic_fn() + verify_timeout_sec
    verified_unit: UnitStatus | None = None
    hello_ok = not require_hello

    while True:
        try:
            after = unit_inspector(unit)
        except Exception:
            after = None
        if after is not None and after.is_running and after.invocation_id != old_inv:
            verified_unit = after
            if require_hello:
                hello_ok = hello_seen_fn(pg_env, pre_epoch)
            if hello_ok:
                break
        now_m = monotonic_fn()
        if now_m >= verify_deadline:
            break
        sleep_fn(min(1.0, max(0.0, verify_deadline - now_m)))

    if verified_unit is None or not hello_ok:
        log_fn(
            f"flow-bridge: post-restart verification failed "
            f"(unit_ok={verified_unit is not None} hello_ok={hello_ok})"
        )
        return (1, "failed:verify")

    try:
        if live_link.resolve(strict=True) != resolved_rel:
            log_fn("flow-bridge: live moved before recording state; skipping state write")
            return (0, "skipped:live-moved")
        write_state_atomic(
            state_file,
            {
                "version": 1,
                "unit": unit,
                "invocationId": verified_unit.invocation_id,
                "pid": verified_unit.main_pid,
                "hash": target_hash,
                "release": resolved_rel.name,
                "updatedAt": now_iso_fn(),
            },
        )
    except (OSError, ValueError) as exc:
        log_fn(f"flow-bridge: restarted but failed to persist state receipt ({exc})")
        return (1, "failed:state")

    hello_tag = "ok" if require_hello else "skipped-no-creds"
    log_fn(
        f"flow-bridge: restarted reason={reason} hash={old_hash_short}->{target_hash[:12]} "
        f"pid={old_pid}->{verified_unit.main_pid} inv={verified_unit.invocation_id[:12]} hello={hello_tag}"
    )
    return (0, "restarted")


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) not in (3, 4):
        sys.stderr.write(
            "usage: selfhost_flow_bridge.py <release-dir> <live-symlink> <env-file> [state-file]\n"
        )
        return 2
    release = Path(args[0])
    live_link = Path(args[1])
    env_file = Path(args[2])
    state_file = Path(args[3]) if len(args) == 4 else DEFAULT_STATE_FILE
    rc, _ = reconcile_flow_bridge(release, live_link, env_file, state_file=state_file)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
