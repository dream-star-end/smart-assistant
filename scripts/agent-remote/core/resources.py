#!/usr/bin/env python3
"""Registry-driven node resource & memory admission (`remote-driver-v4`).

Generalized from `remote-engine-resources.py`:
- Zero hardcoded engine names: slice & memory defaults come from `drivers/registry.json`.
- Pool key is `(node, engineId, profileId)` using master's stable `profileId` (default cap 5).
- When master passes `master_max_lanes` and it differs from node config, enforces `min(node, master)`
  and reports `capDrift=True`.
- Supports isolated `/tmp` test systemd simulation (`OC_REMOTE_TEST_FAKE_SYSTEMD_DIR`) ONLY in non-root
  `/tmp` resource roots for hermetic conformance red/green verification; production uses real `systemctl --user`.
"""
from __future__ import annotations

import calendar
import contextlib
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, Iterator, List, Optional, Set, Tuple

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from core.contract import is_sandbox_path, load_registry  # noqa: E402

MIB = 1024 * 1024
MEMORY_ERROR = "REMOTE_NODE_MEMORY_EXHAUSTED"
CAPACITY_ERROR = "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED"
SLOT_GROUP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}\Z")
BOOT_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
DARWIN_UNIT_RE = re.compile(r"^oc-[a-z0-9_-]+\.(?:scope|slice)\Z")
DARWIN_SYSTEM_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
DEFAULT_MAX_LANES_PER_SLOT_GROUP = 24


class MemoryExhausted(RuntimeError):
    def __init__(self, status: Dict[str, Any]) -> None:
        super().__init__(status["code"])
        self.status = status


class ProfileCapacityExhausted(RuntimeError):
    def __init__(self, engine: str, profile: str, cap: int, cap_drift: bool = False) -> None:
        super().__init__(CAPACITY_ERROR)
        self.engine = engine
        self.profile = profile
        self.cap = cap
        self.cap_drift = cap_drift


def need(ok: Any, code: str = "REMOTE_RESOURCE_STATE_UNKNOWN") -> None:
    if not ok:
        raise RuntimeError(code)


SETTINGS_PATH = Path("/etc/openclaude/remote-engine-resources.json")


def settings() -> Dict[str, Any]:
    path = SETTINGS_PATH
    try:
        st = path.lstat()
    except (FileNotFoundError, NotADirectoryError, PermissionError):
        # Missing override file or root-only /etc/openclaude (e.g. 0700 on shared hosts)
        # means no node resource override is exposed to the unprivileged remote runner.
        return {}
    need(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1 and not (st.st_mode & 0o022))
    return json.loads(path.read_text())


def option(name: str, default: Any) -> Any:
    return os.environ.get("OC_REMOTE_" + name, settings().get(name, default))


def _sandbox_allowed() -> bool:
    raw_root = str(option("RESOURCE_ROOT", str(Path.home() / ".oc-remote-resources")))
    return is_sandbox_path(raw_root)


def is_darwin() -> bool:
    if sys.platform == "darwin":
        return True
    return os.environ.get("OC_REMOTE_TEST_FAKE_DARWIN") == "1" and _sandbox_allowed()


def engine_meta(
    engine: str,
    registry_path: Optional[str] = None,
    *,
    allow_sandbox_override: Optional[bool] = None,
) -> Dict[str, Any]:
    allow = _sandbox_allowed() if allow_sandbox_override is None else allow_sandbox_override
    reg = load_registry(registry_path, allow_sandbox_override=allow)
    for entry in reg.values():
        if entry["engineId"] == engine:
            return entry
    raise RuntimeError("REMOTE_ENGINE_NOT_REGISTERED")


def config(
    engine: str,
    registry_path: Optional[str] = None,
    *,
    allow_sandbox_override: Optional[bool] = None,
) -> Dict[str, Any]:
    meta = engine_meta(engine, registry_path=registry_path, allow_sandbox_override=allow_sandbox_override)
    prefix = engine.upper().replace("-", "_") + "_"
    app_mem = int(option(prefix + "APP_MEMORY", meta["appMemoryMiB"] * MIB))
    socket_mem = int(option(prefix + "SOCKET_MEMORY", meta["socketMemoryMiB"] * MIB))
    app_reserve = int(
        option(prefix + "APP_RESERVE_MEMORY", meta.get("appReserveMiB", meta["appMemoryMiB"]) * MIB)
    )
    socket_reserve = int(
        option(prefix + "SOCKET_RESERVE_MEMORY", meta.get("socketReserveMiB", meta["socketMemoryMiB"]) * MIB)
    )
    values = {
        "slice": str(option(prefix + "SLICE", meta["slice"])),
        "max": int(option(prefix + "MEMORY_MAX", meta["sliceMemoryMiB"] * MIB)),
        "tasks": int(option(prefix + "TASKS_MAX", meta["sliceTasksMax"])),
        "app": app_mem,
        "appReserve": app_reserve,
        "socket": socket_mem,
        "socketReserve": socket_reserve,
        "probe": int(option(prefix + "PROBE_MEMORY", meta["probeMemoryMiB"] * MIB)),
        "headroom": int(option("HEADROOM", meta["headroomMiB"] * MIB)),
        "profileMaxLanes": int(option(prefix + "PROFILE_MAX_LANES", meta["profileMaxLanes"])),
    }
    need(
        re.fullmatch(r"oc-[a-z0-9_-]+\.slice", values["slice"])
        and all(v > 0 for k, v in values.items() if k != "slice")
        and values["appReserve"] <= values["app"]
        and values["socketReserve"] <= values["socket"]
    )
    return values


def _path_matches_resolved(p: Path) -> bool:
    resolved = p.resolve()
    abs_p = p.absolute()
    if resolved == abs_p:
        return True
    return (
        sys.platform == "darwin"
        and is_sandbox_path(abs_p)
        and str(abs_p).startswith("/tmp/")
        and resolved == Path("/private" + str(abs_p))
    )


def directory() -> Path:
    p = Path(str(option("RESOURCE_ROOT", str(Path.home() / ".oc-remote-resources"))))
    p.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = p.lstat()
    need(
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.getuid()
        and not (st.st_mode & 0o077)
        and _path_matches_resolved(p)
    )
    return p


def _fake_systemd_dir() -> Optional[Path]:
    raw = os.environ.get("OC_REMOTE_TEST_FAKE_SYSTEMD_DIR")
    if not raw:
        return None
    res_root = str(directory())
    # Strict safety boundary: fake systemd is ONLY honored inside isolated `/tmp/oc-drvtest-*` (or non-root `/tmp/`) test sandboxes.
    need(
        is_sandbox_path(res_root)
        or (os.getuid() != 0 and res_root.startswith(("/tmp/", "/private/tmp/"))),
        "REMOTE_FAKE_SYSTEMD_FORBIDDEN",
    )
    d = Path(raw).resolve()
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d


def atomic(path: Path, value: str) -> None:
    fd, tmp = tempfile.mkstemp(prefix="." + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            out.write(value)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _run_host(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        env={
            "PATH": "/usr/bin:/bin",
            "HOME": str(Path.home()),
            "XDG_RUNTIME_DIR": "/run/user/" + str(os.getuid()),
        },
        text=True,
        capture_output=True,
        timeout=10,
    )


def systemctl(*args: str) -> subprocess.CompletedProcess[str]:
    return _run_host("/usr/bin/systemctl", "--user", *args)


def _run_darwin_cmd(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        env={
            "PATH": DARWIN_SYSTEM_PATH,
            "HOME": str(Path.home()),
            "LC_ALL": "C",
            "LANG": "C",
        },
        text=True,
        capture_output=True,
        timeout=10,
    )


def _darwin_sysctl(key: str) -> str:
    sysctl_bin = "/usr/sbin/sysctl" if os.path.isfile("/usr/sbin/sysctl") else "sysctl"
    res = _run_darwin_cmd(sysctl_bin, "-n", key)
    need(res.returncode == 0 and bool(res.stdout.strip()), "REMOTE_RESOURCE_STATE_UNKNOWN")
    return res.stdout.strip()


def _darwin_scopes_dir() -> Path:
    d = directory() / "darwin-scopes"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = d.lstat()
    need(
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.getuid()
        and not (st.st_mode & 0o077)
        and _path_matches_resolved(d)
    )
    return d


def _darwin_slices_dir() -> Path:
    d = directory() / "darwin-slices"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = d.lstat()
    need(
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.getuid()
        and not (st.st_mode & 0o077)
        and _path_matches_resolved(d)
    )
    return d


def _read_private_json(path: Path) -> Dict[str, Any]:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        need(
            stat.S_ISREG(st.st_mode)
            and st.st_uid == os.getuid()
            and st.st_nlink == 1
            and not (st.st_mode & 0o077)
            and 0 < st.st_size < 16384
        )
        data = json.loads(os.read(fd, 16384))
    finally:
        os.close(fd)
    need(isinstance(data, dict))
    return data


def _fsync_dir(path: Path) -> None:
    dfd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def darwin_pgid_alive(pgid: int) -> bool:
    need(isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1)
    try:
        os.killpg(pgid, 0)
        return True
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        if exc.errno == errno.EPERM:
            return True
        raise


def _parse_lstart_utc_epoch(raw: str) -> Optional[int]:
    text = raw.strip()
    if not text:
        return None
    try:
        parsed = time.strptime(text, "%a %b %d %H:%M:%S %Y")
        epoch = int(calendar.timegm(parsed))
        return epoch if epoch > 0 else None
    except (ValueError, OverflowError):
        return None


def darwin_process_start_identity(pid: int) -> Optional[str]:
    need(isinstance(pid, int) and not isinstance(pid, bool) and pid > 1)
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    try:
        res = subprocess.run(
            [ps_bin, "-o", "lstart=", "-p", str(pid)],
            env={"PATH": "/bin:/usr/bin", "LC_ALL": "C", "TZ": "UTC"},
            text=True,
            capture_output=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    val = res.stdout.strip()
    return val if val else None


def darwin_pgid_matches_identity(pgid: int, expected_identity: Optional[str]) -> bool:
    """True iff `pgid` is alive AND matches `expected_identity` (prevents signaling a reused PGID)."""
    need(isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1)
    if not darwin_pgid_alive(pgid):
        return False
    if not expected_identity or not isinstance(expected_identity, str):
        return True
    leader_id = darwin_process_start_identity(pgid)
    if leader_id is not None:
        return leader_id == expected_identity
    if not darwin_pgid_has_processes(pgid):
        return False
    expected_epoch = _parse_lstart_utc_epoch(expected_identity)
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    try:
        res = subprocess.run(
            [ps_bin, "-axo", "pgid=,uid=,lstart="],
            env={"PATH": "/bin:/usr/bin", "LC_ALL": "C", "TZ": "UTC"},
            text=True,
            capture_output=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if res.returncode != 0:
        return False
    target_pgid = str(pgid)
    my_uid = str(os.getuid())
    for line in res.stdout.splitlines():
        parts = line.split(None, 2)
        if len(parts) < 3 or parts[0] != target_pgid or parts[1] != my_uid:
            continue
        if expected_epoch is None:
            return True
        member_epoch = _parse_lstart_utc_epoch(parts[2])
        if member_epoch is not None and member_epoch >= expected_epoch - 2:
            return True
    return False


def darwin_ps_process_table() -> List[Tuple[int, int, int, int]]:
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    res = _run_darwin_cmd(ps_bin, "-axo", "pid=,ppid=,pgid=,rss=")
    need(res.returncode == 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
    rows: List[Tuple[int, int, int, int]] = []
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) != 4:
            continue
        if all(p.isdigit() for p in parts):
            rows.append((int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3]) * 1024))
    return rows


def darwin_pgid_rss_map() -> Dict[int, int]:
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    res = _run_darwin_cmd(ps_bin, "-axo", "pgid=,rss=")
    need(res.returncode == 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
    totals: Dict[int, int] = {}
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        if parts[0].isdigit() and parts[1].isdigit():
            pg = int(parts[0])
            rss_bytes = int(parts[1]) * 1024
            totals[pg] = totals.get(pg, 0) + rss_bytes
    return totals


def darwin_tmux_pane_pids(tmux_tmp_dir: str, socket_label: str = "oc-box") -> Set[int]:
    if not isinstance(tmux_tmp_dir, str) or not tmux_tmp_dir:
        return set()
    if not isinstance(socket_label, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", socket_label):
        return set()
    sock_file = Path(tmux_tmp_dir) / f"tmux-{os.getuid()}" / socket_label
    try:
        if not sock_file.exists():
            return set()
    except OSError:
        return set()
    tmux_bin = shutil.which("tmux", path=DARWIN_SYSTEM_PATH) or "tmux"
    try:
        res = subprocess.run(
            [tmux_bin, "-L", socket_label, "list-panes", "-a", "-F", "#{pane_pid}"],
            env={
                "PATH": DARWIN_SYSTEM_PATH,
                "HOME": str(Path.home()),
                "TMUX_TMPDIR": tmux_tmp_dir,
                "LC_ALL": "C",
                "LANG": "C",
            },
            text=True,
            capture_output=True,
            timeout=2.0,
            check=False,
        )
        if res.returncode != 0:
            return set()
        pids: Set[int] = set()
        for line in res.stdout.splitlines():
            tok = line.strip()
            if tok.isdigit():
                pid_val = int(tok)
                if pid_val > 1:
                    pids.add(pid_val)
        return pids
    except (OSError, subprocess.SubprocessError, ValueError):
        return set()


def _collect_descendant_pids(root_pids: Set[int], children_by_ppid: Dict[int, List[int]]) -> Set[int]:
    collected: Set[int] = set()
    stack = list(root_pids)
    while stack:
        cur = stack.pop()
        if cur in collected or cur <= 1:
            continue
        collected.add(cur)
        for child in children_by_ppid.get(cur, ()):
            if child not in collected:
                stack.append(child)
    return collected


def _build_ps_index(
    proc_table: List[Tuple[int, int, int, int]],
) -> Tuple[Dict[int, int], Dict[int, List[int]], Dict[int, Set[int]]]:
    rss_by_pid: Dict[int, int] = {}
    children_by_ppid: Dict[int, List[int]] = {}
    pids_by_pgid: Dict[int, Set[int]] = {}
    for pid, ppid, pgid, rss_bytes in proc_table:
        rss_by_pid[pid] = rss_bytes
        children_by_ppid.setdefault(ppid, []).append(pid)
        pids_by_pgid.setdefault(pgid, set()).add(pid)
    return rss_by_pid, children_by_ppid, pids_by_pgid


def darwin_scope_memory_current(
    entry: Dict[str, Any],
    *,
    proc_table: Optional[List[Tuple[int, int, int, int]]] = None,
    counted_pids: Optional[Set[int]] = None,
) -> int:
    pgid = entry.get("pgid")
    if not (isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1):
        return 0
    if proc_table is None:
        proc_table = darwin_ps_process_table()
    rss_by_pid, children_by_ppid, pids_by_pgid = _build_ps_index(proc_table)
    scope_pids: Set[int] = set(pids_by_pgid.get(pgid, ()))
    tmux_tmp_dir = entry.get("tmuxTmpDir")
    if isinstance(tmux_tmp_dir, str) and tmux_tmp_dir:
        sock_label = str(entry.get("tmuxSocketLabel") or "oc-box")
        pane_pids = darwin_tmux_pane_pids(tmux_tmp_dir, sock_label)
        if pane_pids:
            scope_pids |= _collect_descendant_pids(pane_pids, children_by_ppid)
    total = 0
    for pid in scope_pids:
        if counted_pids is not None:
            if pid in counted_pids:
                continue
            counted_pids.add(pid)
        total += rss_by_pid.get(pid, 0)
    return total


def darwin_slice_memory_current(slice_unit: str) -> int:
    cur_boot = boot_id()
    proc_table = darwin_ps_process_table()
    counted_pids: Set[int] = set()
    total_rss = 0
    for sf in _darwin_scopes_dir().glob("*.json"):
        entry = _read_private_json(sf)
        if entry.get("slice") != slice_unit or entry.get("bootId") != cur_boot:
            continue
        pgid = entry.get("pgid")
        if isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1:
            if darwin_pgid_matches_identity(pgid, entry.get("startIdentity")):
                total_rss += darwin_scope_memory_current(
                    entry,
                    proc_table=proc_table,
                    counted_pids=counted_pids,
                )
    return total_rss


def darwin_pgid_has_processes(pgid: int) -> bool:
    need(isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1)
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    res = _run_darwin_cmd(ps_bin, "-axo", "pgid=")
    need(res.returncode == 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
    target = str(pgid)
    return any(line.strip() == target for line in res.stdout.splitlines())


def darwin_pgid_has_live_processes(pgid: int) -> bool:
    """True if any non-zombie process still belongs to `pgid` (EPERM fails closed as alive)."""
    need(isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1)
    try:
        os.killpg(pgid, 0)
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        if exc.errno == errno.EPERM:
            return True
        raise
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    res = _run_darwin_cmd(ps_bin, "-axo", "pgid=,stat=")
    need(res.returncode == 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
    target = str(pgid)
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == target:
            # A zombie ('Z...') has already exited and awaits parent waitpid().
            if not parts[1].startswith("Z"):
                return True
    return False


def register_darwin_scope(
    unit: str,
    slice_name: str,
    memory_max: int,
    pid: int,
    *,
    pgid: Optional[int] = None,
    sentinel_dir: Optional[Path] = None,
    start_identity: Optional[str] = None,
    tmux_tmp_dir: Optional[str] = None,
    tmux_socket_label: Optional[str] = None,
) -> Dict[str, Any]:
    need(
        isinstance(unit, str)
        and bool(re.fullmatch(r"oc-[a-z0-9_-]+\.scope\Z", unit))
        and isinstance(slice_name, str)
        and bool(re.fullmatch(r"oc-[a-z0-9_-]+\.slice\Z", slice_name))
        and isinstance(pid, int)
        and not isinstance(pid, bool)
        and pid > 1
        and isinstance(memory_max, int)
        and not isinstance(memory_max, bool)
        and memory_max > 0
    )
    resolved_pgid = pid if pgid is None else pgid
    need(isinstance(resolved_pgid, int) and not isinstance(resolved_pgid, bool) and resolved_pgid > 1)
    scopes_dir = _darwin_scopes_dir()
    sentinel = sentinel_dir if sentinel_dir is not None else (scopes_dir / f"sentinel-{unit}")
    sentinel.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = sentinel.lstat()
    need(
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.getuid()
        and not (st.st_mode & 0o077)
        and st.st_dev > 0
        and st.st_ino > 0
    )
    cur_boot = boot_id()
    resolved_identity = start_identity if isinstance(start_identity, str) and start_identity.strip() else darwin_process_start_identity(resolved_pgid)
    entry: Dict[str, Any] = {
        "unit": unit,
        "slice": slice_name,
        "bootId": cur_boot,
        "pgid": resolved_pgid,
        "pid": pid,
        "memoryMax": memory_max,
        "createdAt": int(time.time()),
        "cgroup": f"/darwin.slice/{slice_name}/{unit}",
        "sentinelDir": str(sentinel),
        "dev": int(st.st_dev),
        "inode": int(st.st_ino),
    }
    if resolved_identity:
        entry["startIdentity"] = resolved_identity
    if isinstance(tmux_tmp_dir, str) and tmux_tmp_dir.strip():
        entry["tmuxTmpDir"] = tmux_tmp_dir.strip()
        if isinstance(tmux_socket_label, str) and tmux_socket_label.strip():
            entry["tmuxSocketLabel"] = tmux_socket_label.strip()
    atomic(scopes_dir / (unit + ".json"), json.dumps(entry, sort_keys=True))
    return entry


def parse_darwin_vm_stat(text: str) -> int:
    m = re.search(r"page size of (\d+) bytes", text)
    need(m is not None, "REMOTE_RESOURCE_STATE_UNKNOWN")
    assert m is not None
    page_size = int(m.group(1))
    need(page_size > 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
    counts: Dict[str, int] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        label, raw_val = line.split(":", 1)
        cleaned = raw_val.strip().rstrip(".")
        if cleaned.isdigit():
            counts[label.strip()] = int(cleaned)
    need("Pages free" in counts, "REMOTE_RESOURCE_STATE_UNKNOWN")
    reclaimable_pages = (
        counts.get("Pages free", 0)
        + counts.get("Pages inactive", 0)
        + counts.get("Pages speculative", 0)
        + counts.get("Pages purgeable", 0)
    )
    return reclaimable_pages * page_size


def state(unit: str) -> Dict[str, str]:
    fake = _fake_systemd_dir()
    if fake is not None:
        unit_file = fake / (unit + ".json")
        if not unit_file.exists():
            return {
                "LoadState": "not-found",
                "ActiveState": "inactive",
                "FragmentPath": "",
                "ControlGroup": "",
                "MemoryMax": "infinity",
                "MemoryCurrent": "0",
                "TasksMax": "infinity",
            }
        return json.loads(unit_file.read_text())
    if is_darwin():
        need(isinstance(unit, str) and bool(DARWIN_UNIT_RE.fullmatch(unit)))
        inactive = {
            "LoadState": "not-found",
            "ActiveState": "inactive",
            "FragmentPath": "",
            "ControlGroup": "",
            "MemoryMax": "infinity",
            "MemoryCurrent": "0",
            "TasksMax": "infinity",
        }
        if unit.endswith(".slice"):
            slice_file = _darwin_slices_dir() / (unit + ".json")
            if not slice_file.exists():
                return inactive
            cur = _read_private_json(slice_file)
            total_rss = darwin_slice_memory_current(unit)
            return {
                "LoadState": "loaded",
                "ActiveState": "active",
                "FragmentPath": str(slice_file),
                "ControlGroup": f"/darwin.slice/{unit}",
                "MemoryMax": str(cur.get("MemoryMax", "infinity")),
                "MemoryCurrent": str(total_rss),
                "TasksMax": str(cur.get("TasksMax", "infinity")),
            }
        scope_file = _darwin_scopes_dir() / (unit + ".json")
        if not scope_file.exists():
            return inactive
        entry = _read_private_json(scope_file)
        if entry.get("bootId") != boot_id():
            return {
                **inactive,
                "MemoryMax": str(entry.get("memoryMax", "0")),
                "TasksMax": "128",
            }
        pgid = entry.get("pgid")
        if not (isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 1) or not darwin_pgid_matches_identity(
            pgid, entry.get("startIdentity")
        ):
            return {
                **inactive,
                "MemoryMax": str(entry.get("memoryMax", "0")),
                "TasksMax": "128",
            }
        return {
            "LoadState": "loaded",
            "ActiveState": "active",
            "SubState": "running",
            "FragmentPath": str(scope_file),
            "ControlGroup": f"/darwin.slice/{entry['slice']}/{unit}",
            "MemoryMax": str(entry.get("memoryMax", "0")),
            "MemoryCurrent": str(darwin_scope_memory_current(entry)),
            "TasksMax": "128",
        }
    r = systemctl(
        "show",
        unit,
        "--property=LoadState,ActiveState,FragmentPath,ControlGroup,MemoryMax,MemoryCurrent,TasksMax",
    )
    need(r.returncode == 0)
    return dict(line.split("=", 1) for line in r.stdout.splitlines() if "=" in line)


@contextlib.contextmanager
def locked() -> Iterator[None]:
    fd = os.open(directory() / "admission.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        st = os.fstat(fd)
        need(
            stat.S_ISREG(st.st_mode)
            and st.st_uid == os.getuid()
            and st.st_nlink == 1
            and not (st.st_mode & 0o077)
        )
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def boot_id() -> str:
    if not is_darwin():
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    if sys.platform != "darwin" and _sandbox_allowed():
        override = os.environ.get("OC_REMOTE_TEST_BOOT_ID")
        if override:
            norm = override.strip().lower()
            need(bool(BOOT_UUID_RE.fullmatch(norm)), "REMOTE_RESOURCE_STATE_UNKNOWN")
            return norm
    try:
        raw = _darwin_sysctl("kern.bootsessionuuid").strip().lower()
        need(bool(BOOT_UUID_RE.fullmatch(raw)), "REMOTE_RESOURCE_STATE_UNKNOWN")
        return raw
    except (OSError, RuntimeError, subprocess.SubprocessError):
        if sys.platform == "darwin":
            raise RuntimeError("REMOTE_RESOURCE_STATE_UNKNOWN") from None
    # Non-Darwin test host under OC_REMOTE_TEST_FAKE_DARWIN=1 sandbox fallback.
    norm = Path("/proc/sys/kernel/random/boot_id").read_text().strip().lower()
    need(bool(BOOT_UUID_RE.fullmatch(norm)), "REMOTE_RESOURCE_STATE_UNKNOWN")
    return norm


def boot() -> str:
    return boot_id()


def record_path(key: str) -> Path:
    return directory() / (hashlib.sha256(key.encode()).hexdigest() + ".json")


def records() -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for p in directory().glob("*.json"):
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            st = os.fstat(fd)
            need(
                stat.S_ISREG(st.st_mode)
                and st.st_uid == os.getuid()
                and st.st_nlink == 1
                and not (st.st_mode & 0o077)
                and 0 < st.st_size < 16384
            )
            r = json.loads(os.read(fd, 16384))
        finally:
            os.close(fd)
        need(r.get("version") in (1, 4) and isinstance(r.get("scopes"), dict))
        if r["boot"] == boot():
            rows.append(r)
    return rows


def _is_managed_slice_unit(path: Path, engine: str) -> bool:
    try:
        st = path.lstat()
    except OSError:
        return False
    if not (stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1):
        return False
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return False
    return text.startswith("[Unit]\nDescription=OpenClaude remote " + engine + "\n")


def ensure_slice(
    engine: str,
    registry_path: Optional[str] = None,
    *,
    allow_sandbox_override: Optional[bool] = None,
) -> Dict[str, Any]:
    c = config(engine, registry_path=registry_path, allow_sandbox_override=allow_sandbox_override)
    fake = _fake_systemd_dir()
    if fake is not None:
        unit_file = fake / (c["slice"] + ".json")
        if unit_file.exists():
            cur = json.loads(unit_file.read_text())
            need(cur.get("MemoryMax") == str(c["max"]) and cur.get("TasksMax") == str(c["tasks"]))
        else:
            atomic(
                unit_file,
                json.dumps(
                    {
                        "LoadState": "loaded",
                        "ActiveState": "active",
                        "FragmentPath": str(unit_file),
                        "ControlGroup": "/user.slice/" + c["slice"],
                        "MemoryMax": str(c["max"]),
                        "MemoryCurrent": "0",
                        "TasksMax": str(c["tasks"]),
                    }
                ),
            )
        return c

    if is_darwin():
        slice_file = _darwin_slices_dir() / (c["slice"] + ".json")
        if slice_file.exists():
            cur = _read_private_json(slice_file)
            need(cur.get("managedBy") == "openclaude" and cur.get("engine") == engine)
            if cur.get("MemoryMax") != str(c["max"]) or cur.get("TasksMax") != str(c["tasks"]):
                atomic(
                    slice_file,
                    json.dumps(
                        {
                            "managedBy": "openclaude",
                            "engine": engine,
                            "slice": c["slice"],
                            "MemoryMax": str(c["max"]),
                            "TasksMax": str(c["tasks"]),
                        },
                        sort_keys=True,
                    ),
                )
        else:
            atomic(
                slice_file,
                json.dumps(
                    {
                        "managedBy": "openclaude",
                        "engine": engine,
                        "slice": c["slice"],
                        "MemoryMax": str(c["max"]),
                        "TasksMax": str(c["tasks"]),
                    },
                    sort_keys=True,
                ),
            )
        return c

    slice_body = (
        "[Unit]\nDescription=OpenClaude remote "
        + engine
        + "\n[Slice]\nMemoryMax="
        + str(c["max"])
        + "\nTasksMax="
        + str(c["tasks"])
        + "\n"
    )
    path = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "systemd/user" / c["slice"]
    current = state(c["slice"])
    if current.get("LoadState") == "loaded" and (
        current.get("ActiveState") == "active" or current.get("FragmentPath")
    ):
        if current.get("MemoryMax") != str(c["max"]) or current.get("TasksMax") != str(c["tasks"]):
            need(
                current.get("FragmentPath") == str(path)
                and _is_managed_slice_unit(path, engine)
            )
            atomic(path, slice_body)
            need(systemctl("daemon-reload").returncode == 0)
    else:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        need(not path.exists() and not path.is_symlink())
        atomic(path, slice_body)
        need(systemctl("daemon-reload").returncode == 0)
    need(systemctl("start", c["slice"]).returncode == 0)
    current = state(c["slice"])
    need(
        current.get("ActiveState") == "active"
        and current.get("MemoryMax") == str(c["max"])
        and current.get("TasksMax") == str(c["tasks"])
    )
    return c


def total_memory() -> int:
    if is_darwin():
        if _sandbox_allowed() and os.environ.get("OC_REMOTE_TEST_MEM_TOTAL_BYTES"):
            val = int(os.environ["OC_REMOTE_TEST_MEM_TOTAL_BYTES"])
            need(val > 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
            return val
        try:
            raw = _darwin_sysctl("hw.memsize")
            val = int(raw.strip())
            need(val > 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
            return val
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            if sys.platform == "darwin":
                raise RuntimeError("REMOTE_RESOURCE_STATE_UNKNOWN") from None
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemTotal:"):
            return int(line.split()[1]) * 1024
    raise RuntimeError("REMOTE_RESOURCE_STATE_UNKNOWN")


def available() -> int:
    fake = _fake_systemd_dir()
    if fake is not None and os.environ.get("OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"):
        return int(os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"])
    if is_darwin():
        if _sandbox_allowed() and os.environ.get("OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"):
            val = int(os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"])
            need(val >= 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
            return val
        vm_stat_bin = "/usr/bin/vm_stat" if os.path.isfile("/usr/bin/vm_stat") else "vm_stat"
        try:
            res = _run_darwin_cmd(vm_stat_bin)
            need(res.returncode == 0, "REMOTE_RESOURCE_STATE_UNKNOWN")
            return parse_darwin_vm_stat(res.stdout)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            if sys.platform == "darwin":
                raise RuntimeError("REMOTE_RESOURCE_STATE_UNKNOWN") from None
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) * 1024
    raise RuntimeError("REMOTE_RESOURCE_STATE_UNKNOWN")


def memory_used(unit: str) -> int:
    s = state(unit)
    if s.get("ActiveState") in ("inactive", "failed") and not s.get("ControlGroup"):
        return 0
    need(s.get("MemoryCurrent", "").isdigit())
    return int(s["MemoryCurrent"])


def snapshot(
    engine: str,
    scopes: Dict[str, int],
    rows: List[Dict[str, Any]],
    registry_path: Optional[str] = None,
    *,
    master_max_memory_bytes: Optional[int] = None,
    allow_sandbox_override: Optional[bool] = None,
) -> Dict[str, Any]:
    c = config(engine, registry_path=registry_path, allow_sandbox_override=allow_sandbox_override)
    effective_slice_max = c["max"]
    if master_max_memory_bytes is not None:
        need(type(master_max_memory_bytes) is int and master_max_memory_bytes > 0)
        effective_slice_max = min(c["max"], master_max_memory_bytes)
    budget = sum(scopes.values())
    total = total_memory()
    node_budget = min(int(option("NODE_MEMORY_BUDGET", max(0, total - 768 * MIB))), total)
    node_committed = sum(sum(r["scopes"].values()) for r in rows)
    engine_rows = [r for r in rows if r["engine"] == engine]
    engine_committed = sum(sum(r["scopes"].values()) for r in engine_rows)
    engine_tasks = sum(len(r["scopes"]) * 128 for r in engine_rows)
    current = memory_used(c["slice"])
    free = available()
    ok = (
        node_committed + budget + c["headroom"] <= node_budget
        and engine_committed + budget + c["headroom"] <= effective_slice_max
        and current + budget + c["headroom"] <= effective_slice_max
        and free >= budget + c["headroom"]
    )
    tasks_ok = engine_tasks + len(scopes) * 128 <= c["tasks"]
    code = MEMORY_ERROR if not ok else ("REMOTE_NODE_TASKS_EXHAUSTED" if not tasks_ok else None)
    return {
        "memoryOk": ok and tasks_ok,
        "code": code,
        "activeSessions": sum(r["kind"] == "lane" for r in engine_rows),
        "nodeBudgetBytes": node_budget,
        "sliceMaxBytes": effective_slice_max,
        "committedBytes": node_committed,
        "newBudgetBytes": budget,
        "memAvailableBytes": free,
        "sliceMemoryCurrent": current,
    }


def admit(
    key: str,
    engine: str,
    profile: str,
    scopes: Dict[str, int],
    *,
    kind: str = "lane",
    slot_group_id: Optional[str] = None,
    master_max_lanes: Optional[int] = None,
    master_max_memory_bytes: Optional[int] = None,
    registry_path: Optional[str] = None,
    allow_sandbox_override: Optional[bool] = None,
    test_fault_bypass_admit: bool = False,
) -> Dict[str, Any]:
    if test_fault_bypass_admit:
        need(
            allow_sandbox_override is True and is_sandbox_path(key),
            "REMOTE_FAULT_INJECTION_SANDBOX_ONLY",
        )
    if slot_group_id is not None:
        need(
            isinstance(slot_group_id, str) and bool(SLOT_GROUP_ID_RE.fullmatch(slot_group_id)),
            "REMOTE_MANIFEST_INVALID",
        )
    need(
        scopes
        and isinstance(profile, str)
        and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", profile)
        and all(
            re.fullmatch(r"oc-[a-z0-9_-]+\.scope", u) and type(b) is int and b > 0
            for u, b in scopes.items()
        )
    )
    with locked():
        c = ensure_slice(engine, registry_path=registry_path, allow_sandbox_override=allow_sandbox_override)
        rows = records()
        existing = next((r for r in rows if r["key"] == key), None)
        if existing:
            need(
                existing["engine"] == engine
                and existing["profile"] == profile
                and existing["scopes"] == scopes
                and existing.get("slotGroupId") == slot_group_id
            )
            return existing

        cap_drift = False
        if kind == "lane":
            node_cap = c["profileMaxLanes"]
            if master_max_lanes is not None:
                need(type(master_max_lanes) is int and master_max_lanes > 0)
                cap_drift = master_max_lanes != node_cap
                effective_cap = min(node_cap, master_max_lanes)
            else:
                effective_cap = node_cap
            pool_rows = [
                r
                for r in rows
                if r["kind"] == "lane" and r["engine"] == engine and r["profile"] == profile
            ]
            active_groups = {r.get("slotGroupId") or r["key"] for r in pool_rows}
            my_group = slot_group_id or key
            same_group_lanes = sum(
                1 for r in pool_rows if (r.get("slotGroupId") or r["key"]) == my_group
            )
            max_group_lanes = max(
                effective_cap,
                int(option("MAX_LANES_PER_SLOT_GROUP", DEFAULT_MAX_LANES_PER_SLOT_GROUP)),
            )
            if my_group in active_groups:
                if same_group_lanes >= max_group_lanes and not test_fault_bypass_admit:
                    raise ProfileCapacityExhausted(engine, profile, effective_cap, cap_drift=cap_drift)
            elif len(active_groups) >= effective_cap and not test_fault_bypass_admit:
                raise ProfileCapacityExhausted(engine, profile, effective_cap, cap_drift=cap_drift)

        status = snapshot(
            engine,
            scopes,
            rows,
            registry_path=registry_path,
            master_max_memory_bytes=master_max_memory_bytes,
            allow_sandbox_override=allow_sandbox_override,
        )
        if not status["memoryOk"] and not test_fault_bypass_admit:
            raise MemoryExhausted(status)
        row: Dict[str, Any] = {
            "version": 4,
            "key": key,
            "engine": engine,
            "profile": profile,
            "kind": kind,
            "scopes": scopes,
            "capDrift": cap_drift,
            "boot": boot(),
        }
        if slot_group_id is not None:
            row["slotGroupId"] = slot_group_id
        atomic(record_path(key), json.dumps(row, sort_keys=True))
        return row


def preflight(
    engine: str,
    registry_path: Optional[str] = None,
    *,
    allow_sandbox_override: Optional[bool] = None,
    test_fault_bypass_admit: bool = False,
) -> Dict[str, Any]:
    with locked():
        c = ensure_slice(engine, registry_path=registry_path, allow_sandbox_override=allow_sandbox_override)
        snap = snapshot(
            engine,
            {"preview-app": c["appReserve"], "preview-socket": c["socketReserve"]},
            records(),
            registry_path=registry_path,
            allow_sandbox_override=allow_sandbox_override,
        )
        if test_fault_bypass_admit:
            need(bool(allow_sandbox_override), "REMOTE_FAULT_INJECTION_SANDBOX_ONLY")
            snap = {**snap, "memoryOk": True, "code": None}
        return snap


def release(key: str) -> None:
    """Caller must fence late launches and prove stop first; active scopes retain the claim."""
    with locked():
        row = next((r for r in records() if r["key"] == key), None)
        if not row:
            return
        for unit in row["scopes"]:
            s = state(unit)
            need(s.get("ActiveState") in ("inactive", "failed") and not s.get("ControlGroup"))
        record_path(key).unlink()
        fd = os.open(directory(), os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def stop_unit(unit: str, *, cleanup_sentinel: bool = False) -> None:
    fake = _fake_systemd_dir()
    if fake is not None:
        unit_file = fake / (unit + ".json")
        if unit_file.exists():
            cur = json.loads(unit_file.read_text())
            pid = cur.get("MainPID")
            if isinstance(pid, int) and pid > 1:
                try:
                    os.killpg(pid, 9)
                except OSError:
                    pass
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass
            cgroup_dir = cur.get("FakeCgroupDir")
            if isinstance(cgroup_dir, str) and Path(cgroup_dir).exists():
                (Path(cgroup_dir) / "cgroup.procs").write_text("")
                (Path(cgroup_dir) / "cgroup.events").write_text("populated 0\nfrozen 0\n")
            atomic(
                unit_file,
                json.dumps(
                    {
                        "LoadState": "not-found",
                        "ActiveState": "inactive",
                        "FragmentPath": "",
                        "ControlGroup": "",
                        "MemoryMax": cur.get("MemoryMax", "0"),
                        "MemoryCurrent": "0",
                        "TasksMax": "128",
                    }
                ),
            )
        return
    if is_darwin():
        need(isinstance(unit, str) and bool(DARWIN_UNIT_RE.fullmatch(unit)), "REMOTE_SCOPE_STOP_UNKNOWN")
        scopes_dir = _darwin_scopes_dir()
        scope_file = scopes_dir / (unit + ".json")
        if not scope_file.exists():
            return
        entry = _read_private_json(scope_file)
        if entry.get("bootId") == boot_id():
            pgid = entry.get("pgid")
            expected_identity = entry.get("startIdentity")
            if (
                isinstance(pgid, int)
                and not isinstance(pgid, bool)
                and pgid > 1
                and darwin_pgid_matches_identity(pgid, expected_identity)
            ):
                try:
                    os.killpg(pgid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    raise RuntimeError("REMOTE_SCOPE_STOP_UNKNOWN") from None
                term_deadline = time.monotonic() + 0.3
                while (
                    time.monotonic() < term_deadline
                    and darwin_pgid_matches_identity(pgid, expected_identity)
                    and darwin_pgid_has_live_processes(pgid)
                ):
                    time.sleep(0.02)
                if darwin_pgid_matches_identity(pgid, expected_identity) and darwin_pgid_has_live_processes(pgid):
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        raise RuntimeError("REMOTE_SCOPE_STOP_UNKNOWN") from None
                    kill_deadline = time.monotonic() + 2.0
                    while (
                        time.monotonic() < kill_deadline
                        and darwin_pgid_matches_identity(pgid, expected_identity)
                        and darwin_pgid_has_live_processes(pgid)
                    ):
                        time.sleep(0.02)
                need(
                    not (
                        darwin_pgid_matches_identity(pgid, expected_identity)
                        and darwin_pgid_has_live_processes(pgid)
                    ),
                    "REMOTE_SCOPE_STOP_UNKNOWN",
                )
        scope_file.unlink(missing_ok=True)
        _fsync_dir(scopes_dir)
        if cleanup_sentinel:
            sdir = entry.get("sentinelDir")
            if isinstance(sdir, str) and sdir:
                sp = Path(sdir)
                if sp.exists() and not sp.is_symlink() and sp.parent.resolve() == scopes_dir.resolve():
                    try:
                        sp.rmdir()
                    except OSError:
                        pass
        return
    systemctl("kill", "--signal=KILL", "--kill-whom=all", unit)
    systemctl("stop", unit)
    st = state(unit)
    need(st.get("ActiveState") in ("inactive", "failed") and not st.get("ControlGroup"), "REMOTE_SCOPE_STOP_UNKNOWN")
    systemctl("reset-failed", unit)


def reconcile() -> Dict[str, Any]:
    """Reap stale cross-boot claims and dead Darwin scopes while retaining live claims."""
    with locked():
        cur_boot = boot_id()
        removed_claims: List[str] = []
        claimed_units: Set[str] = set()
        res_dir = directory()
        for p in list(res_dir.glob("*.json")):
            r = _read_private_json(p)
            need(r.get("version") in (1, 4) and isinstance(r.get("scopes"), dict))
            if r.get("boot") != cur_boot:
                p.unlink(missing_ok=True)
                removed_claims.append(str(r.get("key") or p.name))
            else:
                claimed_units.update(r["scopes"].keys())
        if removed_claims:
            _fsync_dir(res_dir)

        removed_scopes: List[str] = []
        active_scopes: List[str] = []
        if is_darwin():
            scopes_dir = _darwin_scopes_dir()
            for sf in list(scopes_dir.glob("*.json")):
                entry = _read_private_json(sf)
                unit = str(entry.get("unit") or sf.stem)
                pgid = entry.get("pgid")
                same_boot = entry.get("bootId") == cur_boot
                alive = (
                    same_boot
                    and isinstance(pgid, int)
                    and not isinstance(pgid, bool)
                    and pgid > 1
                    and darwin_pgid_matches_identity(pgid, entry.get("startIdentity"))
                )
                if alive:
                    active_scopes.append(unit)
                    continue
                sf.unlink(missing_ok=True)
                removed_scopes.append(unit)
                if (not same_boot) or (unit not in claimed_units):
                    sdir = entry.get("sentinelDir")
                    if isinstance(sdir, str) and sdir:
                        sp = Path(sdir)
                        if sp.exists() and not sp.is_symlink() and sp.parent.resolve() == scopes_dir.resolve():
                            try:
                                sp.rmdir()
                            except OSError:
                                pass
            if removed_scopes:
                _fsync_dir(scopes_dir)

        return {
            "bootId": cur_boot,
            "removedClaims": removed_claims,
            "removedScopes": removed_scopes,
            "activeScopes": active_scopes,
        }


def register_fake_scope(unit: str, slice_name: str, memory_max: int, pid: int, cgroup_dir: Path) -> None:
    fake = _fake_systemd_dir()
    need(fake is not None, "REMOTE_FAKE_SYSTEMD_DISABLED")
    cgroup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    (cgroup_dir / "cgroup.procs").write_text(f"{pid}\n")
    (cgroup_dir / "cgroup.events").write_text("populated 1\nfrozen 0\n")
    atomic(
        fake / (unit + ".json"),
        json.dumps(
            {
                "LoadState": "loaded",
                "ActiveState": "active",
                "SubState": "running",
                "FragmentPath": "",
                "ControlGroup": f"/user.slice/{slice_name}/{unit}",
                "FakeCgroupDir": str(cgroup_dir),
                "MainPID": pid,
                "MemoryMax": str(memory_max),
                "MemoryCurrent": str(min(memory_max, 16 * MIB)),
                "TasksMax": "128",
            }
        ),
    )
