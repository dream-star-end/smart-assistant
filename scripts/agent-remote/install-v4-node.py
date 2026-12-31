#!/usr/bin/env python3
"""Content-addressed pure `remote-driver-v4` node bundle installer (`OCV5-749` / `OCV5-928`).

Installs `/opt/openclaude/remote-driver/<controllerSha256>/{core,drivers}` with all v4 core
modules, `drivers/registry.json`, production drivers (`cc`, `codex`, `antigravity`), and every
declared split driver helper module (`helperModules`, e.g. Antigravity's three sibling helpers).
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import inspect
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional

AGENT_REMOTE_DIR = Path(__file__).resolve().parent
if str(AGENT_REMOTE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_REMOTE_DIR))

from core.contract import (  # noqa: E402
    compute_core_digest,
    compute_driver_digest,
    file_sha256,
    load_registry,
    resolve_driver_contract_path,
)

KEY_COMMENT = "oc-rpool-v4"
PROBE_KEY_COMMENT = "oc-rpool-probe"
PRODUCTION_DRIVERS = ("cc", "codex", "antigravity")
OC_BRIDGE_PLUGIN_FILES = (
    ".claude-plugin/plugin.json",
    "hooks/hooks.json",
    "hooks/register.ts",
    "hooks/frames.ts",
)
DARWIN_PYTHON_PATH_RE = re.compile(
    r"^/(?:usr/bin/python3"
    r"|opt/homebrew/bin/python3(?:\.[0-9]{1,2})?"
    r"|usr/local/bin/python3(?:\.[0-9]{1,2})?"
    r"|Library/Frameworks/Python\.framework/Versions/3\.[0-9]{1,2}/bin/python3(?:\.[0-9]{1,2})?"
    r"|opt/openclaude/remote-driver/bin/python3)\Z"
)
_MANAGED_V4_CMD_RE = re.compile(r'command="/[^"]+/python3(?:\.[0-9]{1,2})? -I -B /opt/openclaude/remote-driver/')
ALLOWED_SSH_KEY_TYPES = frozenset({
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "ssh-rsa",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
})


def validate_port(port: Any, label: str = "port") -> int:
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise ValueError(f"Invalid {label}: {port!r} (expected integer 1..65535)")
    return port


def compute_oc_bridge_digest(files_bytes: Dict[str, bytes]) -> str:
    h = hashlib.sha256()
    for rel in sorted(files_bytes.keys()):
        data = files_bytes[rel]
        h.update(f"{rel}\0{len(data)}\0".encode("utf-8"))
        h.update(data)
    return h.hexdigest()


def read_and_validate_host_ed25519_pub(path: Path = Path("/etc/ssh/ssh_host_ed25519_key.pub")) -> str:
    if not path.is_file() or path.is_symlink():
        raise RuntimeError(f"Missing or unsafe SSH host key: {path}")
    raw = path.read_text(encoding="utf-8").strip()
    if any(ch in raw for ch in ("\x00", "\r", "\n")):
        raise RuntimeError(f"Invalid control character in SSH host key: {path}")
    parts = raw.split()
    if len(parts) < 2 or parts[0] != "ssh-ed25519":
        raise RuntimeError(f"Malformed SSH host ed25519 public key: {path}")
    decoded = base64.b64decode(parts[1], validate=True)
    if len(decoded) < 16:
        raise RuntimeError(f"SSH host ed25519 public key material too short: {path}")
    return f"{parts[0]} {parts[1]}"


def validate_python_path(node_os: str, python_path: str) -> str:
    cleaned = python_path.strip()
    if any(ch in cleaned for ch in ("\x00", "\r", "\n")) or not cleaned:
        raise ValueError(f"Invalid pythonPath: {python_path!r}")
    if node_os == "linux":
        if cleaned != "/usr/bin/python3":
            raise ValueError(f"Linux nodes only allow /usr/bin/python3 (got {cleaned!r})")
        return cleaned
    if node_os in ("darwin", "auto"):
        if not DARWIN_PYTHON_PATH_RE.fullmatch(cleaned):
            raise ValueError(f"Python path not in allowlist: {cleaned!r}")
        return cleaned
    raise ValueError(f"Unsupported node_os: {node_os!r}")


def drop_privileges_for_user(uid: int, gid: int, *, os_mod: Any = os) -> None:
    if hasattr(os_mod, "setgroups"):
        try:
            os_mod.setgroups([gid])
        except OSError:
            os_mod.setgroups([])
    if hasattr(os_mod, "setresgid"):
        os_mod.setresgid(gid, gid, gid)
    else:
        os_mod.setgid(gid)
    if hasattr(os_mod, "setresuid"):
        os_mod.setresuid(uid, uid, uid)
    else:
        os_mod.setuid(uid)


def build_remote_bootstrap_command(
    use_sudo: bool,
    node_os: str,
    python_path: str,
    script: str,
) -> str:
    sudo_prefix = "sudo -n " if use_sudo else ""
    quoted_script = shlex.quote(script)
    validated = validate_python_path(node_os, python_path) if python_path else ""
    if node_os == "linux":
        py = validated or "/usr/bin/python3"
        return f"{sudo_prefix}{shlex.quote(py)} -I -B -c {quoted_script}"

    # Verify root-owned, non-stub /usr/bin/python3 (>= 3.9, not group/world writable).
    root_darwin_py_check = (
        '[ -x /usr/bin/python3 ] && '
        '(! command -v xcode-select >/dev/null 2>&1 || xcode-select -p >/dev/null 2>&1) && '
        '/usr/bin/python3 -I -B -c '
        '"import os,stat,sys; '
        "s0=os.stat('/usr/bin/python3'); "
        "s1=os.stat(os.path.realpath(sys.executable)); "
        'sys.exit(0 if sys.version_info>=(3,9) and s0.st_uid==0 and not (s0.st_mode&0o022) '
        'and s1.st_uid==0 and not (s1.st_mode&0o022) else 1)" '
        "</dev/null >/dev/null 2>&1"
    )

    if use_sudo:
        # Privileged install on Darwin MUST prefer root-owned /usr/bin/python3 (CLT)
        # so user-writable Homebrew Python is never silently executed as root.
        if validated and validated != "/usr/bin/python3":
            warn_msg = (
                "WARNING: root-owned /usr/bin/python3 (>=3.9 CLT) unavailable on Darwin; "
                f"falling back to explicit --python-path {validated} under sudo"
            )
            darwin_sudo_cmd = (
                f"if {root_darwin_py_check}; then "
                f"exec sudo -n /usr/bin/python3 -I -B -c {quoted_script}; "
                f"else echo {shlex.quote(warn_msg)} >&2; "
                f"exec sudo -n {shlex.quote(validated)} -I -B -c {quoted_script}; fi"
            )
        else:
            darwin_sudo_cmd = (
                f"if {root_darwin_py_check}; then "
                f"exec sudo -n /usr/bin/python3 -I -B -c {quoted_script}; "
                'else echo "NO_ROOT_OWNED_DARWIN_PYTHON3: install Xcode Command Line Tools '
                'or pass explicit --python-path" >&2; exit 127; fi'
            )
        if node_os == "darwin":
            return darwin_sudo_cmd
        linux_py = validated if (validated == "/usr/bin/python3") else "/usr/bin/python3"
        return (
            'if [ "$(uname -s)" = "Darwin" ]; then '
            f"{darwin_sudo_cmd}; "
            f"else exec sudo -n {shlex.quote(linux_py)} -I -B -c {quoted_script}; fi"
        )

    if validated:
        return f"{shlex.quote(validated)} -I -B -c {quoted_script}"
    darwin_loop = (
        f"if {root_darwin_py_check}; then exec /usr/bin/python3 -I -B -c {quoted_script}; fi; "
        "for p in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do "
        'if [ -x "$p" ] && "$p" -I -B -c "import sys; sys.exit(0 if sys.version_info >= (3,9) else 1)" '
        "</dev/null >/dev/null 2>&1; then "
        f'exec "$p" -I -B -c {quoted_script}; fi; done; '
        'echo "NO_USABLE_DARWIN_PYTHON3" >&2; exit 127'
    )
    if node_os == "darwin":
        return darwin_loop
    # auto: Darwin probes root-owned /usr/bin/python3 then Homebrew/usr-local; Linux runs /usr/bin/python3 directly.
    return (
        'if [ "$(uname -s)" = "Darwin" ]; then '
        f"{darwin_loop}; "
        f"else exec /usr/bin/python3 -I -B -c {quoted_script}; fi"
    )


def normalize_ssh_public_key(raw_pubkey: str, *, comment: str = KEY_COMMENT) -> str:
    trimmed = raw_pubkey.rstrip("\r\n")
    if "\n" in trimmed or "\r" in trimmed or "\x00" in trimmed:
        raise ValueError("Invalid control character in SSH public key")
    tokens = trimmed.strip().split()
    if len(tokens) < 2:
        raise ValueError("SSH public key must contain '<type> <base64>'")
    key_type, key_b64 = tokens[0], tokens[1]
    if key_type not in ALLOWED_SSH_KEY_TYPES:
        raise ValueError(f"Unsupported SSH public key type: {key_type}")
    decoded = base64.b64decode(key_b64, validate=True)
    if len(decoded) < 16:
        raise ValueError("Decoded SSH public key blob is too short")
    return f"{key_type} {key_b64} {comment}"


def normalize_managed_ssh_public_key(raw_pubkey: str) -> str:
    return normalize_ssh_public_key(raw_pubkey, comment=KEY_COMMENT)


def normalize_additional_masters(entries: Any, primary_key: str = "") -> List[Dict[str, Any]]:
    """Only explicitly pinned, independent execution identities. Never adopt old node keys."""
    if not isinstance(entries, list) or len(entries) > 8:
        raise ValueError("Expected up to eight additionalMasters")
    seen = {normalize_managed_ssh_public_key(primary_key)} if primary_key else set()
    normalized = []
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {"publicKey", "sourceIps"}:
            raise ValueError("Expected additional master with publicKey and sourceIps")
        if not isinstance(entry["publicKey"], str):
            raise ValueError("Expected SSH public key")
        public_key = normalize_managed_ssh_public_key(entry["publicKey"])
        if public_key in seen:
            raise ValueError("Repeated master SSH key")
        seen.add(public_key)
        ips = entry["sourceIps"]
        if not isinstance(ips, list) or not 1 <= len(ips) <= 8:
            raise ValueError("Expected 1-8 explicit master IPs")
        if any(not isinstance(ip, str) or "%" in ip for ip in ips):
            raise ValueError("Expected literal master IPs without scope IDs")
        normalized.append({"publicKey": public_key, "sourceIps": sorted({str(ipaddress.ip_address(ip)) for ip in ips})})
    return normalized


def is_managed_v4_authorized_key_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return False
    if stripped.endswith(f" {KEY_COMMENT}"):
        return True
    return bool(_MANAGED_V4_CMD_RE.search(stripped))


def is_managed_probe_authorized_key_line(line: str, probe_key_b64: str = "") -> bool:
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return False
    if stripped.endswith(f" {PROBE_KEY_COMMENT}"):
        return True
    if probe_key_b64 and "oc-remote-hostd.py --serve-mux" in stripped and probe_key_b64 in stripped.split():
        return True
    return False


def build_updated_authorized_keys(
    existing_lines: List[str],
    guard_py: str,
    raw_pubkey: str,
    *,
    python_path: str = "/usr/bin/python3",
    probe_pubkey: str = "",
    hostd_path: str = "",
) -> tuple[List[str], int]:
    canonical_pub = normalize_managed_ssh_public_key(raw_pubkey)
    v4_key_b64 = canonical_pub.split()[1]
    probe_line = ""
    probe_key_b64 = ""
    if probe_pubkey:
        canonical_probe = normalize_ssh_public_key(probe_pubkey, comment=PROBE_KEY_COMMENT)
        probe_parts = canonical_probe.split()
        probe_key_b64 = probe_parts[1]
        if probe_key_b64 == v4_key_b64:
            raise ValueError("Probe SSH public key must be distinct from v4 execution public key")
        resolved_hostd = hostd_path or "/home/box/.openclaude/bin/oc-remote-hostd.py"
        probe_line = (
            f'command="{python_path} {resolved_hostd} --serve-mux",'
            f"no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc "
            f"{probe_parts[0]} {probe_parts[1]} {PROBE_KEY_COMMENT}"
        )
    preserved = [
        ln for ln in existing_lines
        if not is_managed_v4_authorized_key_line(ln)
        and not (probe_line and is_managed_probe_authorized_key_line(ln, probe_key_b64))
    ]
    forced_line = (
        f'command="{python_path} -I -B {guard_py}",'
        f"no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc {canonical_pub}"
    )
    out = [*preserved, forced_line]
    if probe_line:
        out.append(probe_line)
    return out, len(preserved)


def install_authorized_key_pinned(
    user_home: Path,
    target_uid: int,
    target_gid: int,
    guard_py: str,
    raw_pubkey: str,
    *,
    python_path: str = "/usr/bin/python3",
) -> int:
    canonical_pub = normalize_managed_ssh_public_key(raw_pubkey)
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    home_fd = os.open(str(user_home), dir_flags)
    try:
        hst = os.fstat(home_fd)
        if not stat.S_ISDIR(hst.st_mode) or hst.st_uid not in (target_uid, 0):
            raise RuntimeError(f"Untrusted user home directory owner/mode for uid={target_uid}: {user_home}")
        try:
            os.mkdir(".ssh", 0o700, dir_fd=home_fd)
        except FileExistsError:
            pass
        ssh_fd = os.open(".ssh", dir_flags, dir_fd=home_fd)
        try:
            sst = os.fstat(ssh_fd)
            if not stat.S_ISDIR(sst.st_mode) or sst.st_uid != target_uid:
                raise RuntimeError("Refusing foreign or non-directory .ssh")
            os.fchmod(ssh_fd, 0o700)
            existing_lines: List[str] = []
            try:
                ak_fd = os.open("authorized_keys", os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=ssh_fd)
            except FileNotFoundError:
                ak_fd = -1
            if ak_fd >= 0:
                try:
                    ast = os.fstat(ak_fd)
                    if not stat.S_ISREG(ast.st_mode) or ast.st_uid != target_uid or ast.st_nlink != 1:
                        raise RuntimeError("Refusing unsafe existing authorized_keys")
                    with os.fdopen(ak_fd, "rb") as ak_f:
                        existing_lines = ak_f.read().decode("utf-8").splitlines()
                except Exception:
                    try:
                        os.close(ak_fd)
                    except OSError:
                        pass
                    raise
            new_lines, preserved_count = build_updated_authorized_keys(
                existing_lines, guard_py, canonical_pub, python_path=python_path
            )
            tmp_name = f".authorized_keys.{os.getpid()}.{base64.urlsafe_b64encode(os.urandom(6)).decode('ascii')}.tmp"
            wflags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
            tfd = os.open(tmp_name, wflags, 0o600, dir_fd=ssh_fd)
            try:
                os.fchmod(tfd, 0o600)
                with os.fdopen(tfd, "wb") as tf:
                    tf.write(("\n".join(new_lines) + "\n").encode("utf-8"))
                    tf.flush()
                    os.fsync(tf.fileno())
                os.replace(tmp_name, "authorized_keys", src_dir_fd=ssh_fd, dst_dir_fd=ssh_fd)
                try:
                    os.fsync(ssh_fd)
                except OSError:
                    pass
            except Exception:
                try:
                    os.unlink(tmp_name, dir_fd=ssh_fd)
                except OSError:
                    pass
                raise
            return preserved_count
        finally:
            os.close(ssh_fd)
    finally:
        os.close(home_fd)


def _read_regular_bundle_file(path: Path, expected_parent: Path, label: str) -> bytes:
    if path.is_symlink():
        raise RuntimeError(f"Symlink forbidden for {label}: {path}")
    resolved = path.resolve()
    if resolved.parent != expected_parent.resolve() or not resolved.is_file():
        raise RuntimeError(f"Missing required bundle file for {label}: {path}")
    return resolved.read_bytes()


def _resolve_oc_bridge_dir(src_root: Path, *, agent_remote_dir: Optional[Path], explicit_dir: Optional[Path]) -> Optional[Path]:
    if explicit_dir is not None:
        return explicit_dir.resolve()
    candidates: List[Path] = []
    if len(src_root.parents) >= 2:
        candidates.append(src_root.parents[1] / "packages" / "gateway" / "box-bridge-mod" / "oc-bridge")
    if agent_remote_dir is None and len(AGENT_REMOTE_DIR.parents) >= 2:
        candidates.append(AGENT_REMOTE_DIR.parents[1] / "packages" / "gateway" / "box-bridge-mod" / "oc-bridge")
    for cand in candidates:
        if cand.is_dir() and all((cand / rel).is_file() and not (cand / rel).is_symlink() for rel in OC_BRIDGE_PLUGIN_FILES):
            return cand.resolve()
    return None


def build_bundle_payload(
    ssh_user: str,
    source_ips: List[str],
    ssh_port: int,
    *,
    agent_remote_dir: Optional[Path] = None,
    node_os: str = "auto",
    python_path: str = "",
    guard_ssh_port: Optional[int] = None,
    install_hostd: bool = True,
    probe_public_key: str = "",
    box_bridge_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    ssh_port = validate_port(ssh_port, "ssh_port")
    effective_guard_port = ssh_port if guard_ssh_port is None else validate_port(guard_ssh_port, "guard_ssh_port")
    norm_os = str(node_os or "auto").strip().lower()
    if norm_os not in ("auto", "linux", "darwin"):
        raise ValueError(f"Unsupported node_os: {node_os!r} (expected auto|linux|darwin)")
    norm_py = str(python_path or "").strip()
    if norm_py:
        norm_py = validate_python_path(norm_os, norm_py)
    src_root = (agent_remote_dir or AGENT_REMOTE_DIR).resolve()
    core_dir = src_root / "core"
    drivers_dir = src_root / "drivers"
    controller_path = core_dir / "controller.py"
    controller_sha = file_sha256(controller_path)
    core_digest = compute_core_digest(core_dir)

    reg_raw = json.loads((drivers_dir / "registry.json").read_text(encoding="utf-8"))
    prod_drivers = {
        k: v for k, v in (reg_raw.get("drivers") or {}).items() if k in PRODUCTION_DRIVERS
    }
    if set(prod_drivers.keys()) != set(PRODUCTION_DRIVERS):
        raise RuntimeError(f"Missing production drivers in registry.json: {list(prod_drivers.keys())}")
    prod_registry_bytes = (
        json.dumps({"version": 4, "drivers": prod_drivers}, indent=2) + "\n"
    ).encode("utf-8")

    files_b64: Dict[str, Dict[str, Any]] = {}
    for py_file in sorted(core_dir.glob("*.py")):
        if py_file.is_file() and not py_file.is_symlink():
            files_b64[f"core/{py_file.name}"] = {
                "b64": base64.b64encode(py_file.read_bytes()).decode("ascii"),
                "mode": 0o755,
            }
    contract_src = resolve_driver_contract_path(core_dir=core_dir)
    if contract_src is None or contract_src.is_symlink() or not contract_src.is_file():
        raise RuntimeError(f"Missing single-source driver contract JSON for bundle: {core_dir}")
    contract_bytes = contract_src.resolve().read_bytes()
    files_b64["core/driver_contract.json"] = {
        "b64": base64.b64encode(contract_bytes).decode("ascii"),
        "mode": 0o644,
    }
    driver_digests: Dict[str, str] = {}
    for drv_name in PRODUCTION_DRIVERS:
        meta = prod_drivers[drv_name]
        module_rel = str(meta["module"])
        drv_file = src_root / module_rel
        drv_bytes = _read_regular_bundle_file(drv_file, drivers_dir, f"driver:{drv_name}")
        files_b64[module_rel] = {
            "b64": base64.b64encode(drv_bytes).decode("ascii"),
            "mode": 0o755,
        }
        raw_helpers = meta.get("helperModules") or []
        for helper_rel in sorted(set(str(h) for h in raw_helpers)):
            helper_file = src_root / helper_rel
            helper_bytes = _read_regular_bundle_file(
                helper_file, drivers_dir, f"driver-helper:{drv_name}:{helper_rel}"
            )
            files_b64[helper_rel] = {
                "b64": base64.b64encode(helper_bytes).decode("ascii"),
                "mode": 0o644,
            }
        digest, _ = compute_driver_digest(meta, src_root)
        driver_digests[drv_name] = digest

    files_b64["drivers/registry.json"] = {
        "b64": base64.b64encode(prod_registry_bytes).decode("ascii"),
        "mode": 0o644,
    }

    payload: Dict[str, Any] = {
        "controllerSha256": controller_sha,
        "coreDigest": core_digest,
        "driverDigests": driver_digests,
        "sshUser": ssh_user,
        "sourceIps": source_ips,
        "sshPort": ssh_port,
        "guardSshPort": effective_guard_port,
        "nodeOs": norm_os,
        "files": files_b64,
    }
    if norm_py:
        payload["pythonPath"] = norm_py
    if install_hostd:
        hostd_path = src_root / "oc-remote-hostd.py"
        if hostd_path.is_file() and not hostd_path.is_symlink():
            hostd_bytes = hostd_path.read_bytes()
            payload["hostdScriptB64"] = base64.b64encode(hostd_bytes).decode("ascii")
            payload["hostdSha256"] = hashlib.sha256(hostd_bytes).hexdigest()
        if probe_public_key:
            payload["probePublicKey"] = normalize_ssh_public_key(probe_public_key, comment=PROBE_KEY_COMMENT)
    oc_bridge_root = _resolve_oc_bridge_dir(src_root, agent_remote_dir=agent_remote_dir, explicit_dir=box_bridge_dir)
    if oc_bridge_root is not None:
        bridge_files: Dict[str, Dict[str, Any]] = {}
        bridge_raw: Dict[str, bytes] = {}
        for rel in OC_BRIDGE_PLUGIN_FILES:
            fp = oc_bridge_root / rel
            if fp.is_symlink() or not fp.is_file():
                raise RuntimeError(f"Missing or unsafe oc-bridge file: {fp}")
            raw_b = fp.read_bytes()
            bridge_raw[rel] = raw_b
            bridge_files[rel] = {
                "b64": base64.b64encode(raw_b).decode("ascii"),
                "mode": 0o644,
            }
        payload["ocBridgeFiles"] = bridge_files
        payload["ocBridgeDigest"] = compute_oc_bridge_digest(bridge_raw)
    return payload


def select_guard_controllers(base_root, primary, required):
    """Also embedded in the node installer. Only entry zero can admit new work."""
    if not isinstance(required, list) or not all(
        isinstance(d, str) and re.fullmatch(r"[0-9a-f]{64}", d) for d in [primary, *required]
    ):
        raise ValueError("Invalid drain controller digest")
    # The outgoing primary covers admissions racing the master's binding snapshot.
    pins = list(dict.fromkeys([primary, *required]))
    if len(pins) > 8:
        raise RuntimeError("Too many live drain controllers; refusing guard rotation")

    def entry(digest):
        return {"path": str(base_root / digest / "core/controller.py"), "sha256": digest}

    def verified_mtime(digest):
        directory = base_root / digest
        controller = directory / "core/controller.py"
        for path in (directory, directory / "core", controller):
            st = path.lstat()
            kind = stat.S_ISREG if path == controller else stat.S_ISDIR
            if not kind(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o022:
                raise ValueError("Unsafe drain controller")
        if (st.st_nlink != 1 or st.st_size > 262144
                or hashlib.sha256(controller.read_bytes()).hexdigest() != digest):
            raise ValueError("Invalid drain controller file")
        return st.st_mtime_ns

    for digest in pins[1:]:
        try:
            verified_mtime(digest)
        except (OSError, ValueError) as exc:
            raise RuntimeError(f"Unverified live drain controller {digest[:12]}; refusing guard rotation") from exc
    # Legacy installs and rollbacks: use installation time, not the hash's lexical rank.
    recent = []
    for sibling in base_root.iterdir():
        if sibling.name in pins or not re.fullmatch(r"[0-9a-f]{64}", sibling.name):
            continue
        try:
            recent.append((verified_mtime(sibling.name), sibling.name))
        except (OSError, ValueError):
            continue
    pins.extend(digest for _, digest in sorted(recent, reverse=True)[:8 - len(pins)])
    return [entry(digest) for digest in pins]


def install_bundle_locally(payload: Dict[str, Any], base_root: Path) -> Dict[str, Any]:
    """Install a content-addressed v4 bundle into an isolated local directory (empty-dir verification)."""
    ctrl_sha = str(payload["controllerSha256"])
    bundle_root = base_root.resolve() / ctrl_sha
    for p in (base_root.resolve(), bundle_root, bundle_root / "core", bundle_root / "drivers"):
        p.mkdir(mode=0o755, parents=True, exist_ok=True)
        os.chmod(p, 0o755)
    controllers = select_guard_controllers(base_root.resolve(), ctrl_sha, payload.get("drainControllers", []))
    for rel, spec in sorted(payload["files"].items()):
        dst = bundle_root / rel
        raw = base64.b64decode(spec["b64"], validate=True)
        fd, tmp_s = tempfile.mkstemp(prefix="." + dst.name + ".", dir=str(dst.parent))
        try:
            os.fchmod(fd, int(spec["mode"]))
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_s, dst)
        finally:
            if os.path.exists(tmp_s):
                os.unlink(tmp_s)
    actual_ctrl_sha = file_sha256(bundle_root / "core" / "controller.py")
    if actual_ctrl_sha != ctrl_sha:
        raise RuntimeError(f"Controller sha mismatch: {actual_ctrl_sha} != {ctrl_sha}")
    target_os = str(payload.get("nodeOs") or "linux").strip().lower()
    if target_os == "auto":
        target_os = "darwin" if sys.platform == "darwin" else "linux"
    guard_port = validate_port(int(payload.get("guardSshPort") or payload["sshPort"]), "guardSshPort")
    if target_os == "darwin":
        home_dir = f"/Users/{payload['sshUser']}"
        py_path = str(payload.get("pythonPath") or "/opt/homebrew/bin/python3")
        validate_python_path("darwin", py_path)
        guard_cfg: Dict[str, Any] = {
            "version": 4,
            "user": payload["sshUser"],
            "sourceIps": payload["sourceIps"],
            "sshPort": guard_port,
            "rootPrefix": f"{home_dir}/oc-remotedrv-",
            "controllers": controllers,
            "os": "darwin",
            "pythonPath": py_path,
        }
    else:
        home_dir = f"/home/{payload['sshUser']}"
        py_path = "/usr/bin/python3"
        guard_cfg = {
            "version": 4,
            "user": payload["sshUser"],
            "sourceIps": payload["sourceIps"],
            "sshPort": guard_port,
            "rootPrefix": f"{home_dir}/oc-remotedrv-",
            "controllers": controllers,
        }
    guard_path = bundle_root / "core" / "guard.json"
    guard_path.write_text(json.dumps(guard_cfg, indent=2) + "\n", encoding="utf-8")
    os.chmod(guard_path, 0o644)
    return {
        "ok": True,
        "bundleRoot": str(bundle_root),
        "controllerPath": str(bundle_root / "core" / "controller.py"),
        "registryPath": str(bundle_root / "drivers" / "registry.json"),
        "guardPath": str(bundle_root / "core" / "guard.py"),
        "coreDigest": compute_core_digest(bundle_root / "core"),
        "driverDigests": dict(payload["driverDigests"]),
        "nodeOs": target_os,
        "homeDir": home_dir,
        "pythonPath": py_path,
        "guardSshPort": guard_port,
    }


def ensure_host_exec_keydir(key_dir: Path, key_id: str) -> Dict[str, str]:
    if os.getuid() != 0:
        raise RuntimeError("--prepare-host-keys must run as root (uid 0)")
    key_dir.mkdir(mode=0o755, parents=True, exist_ok=True)
    os.chown(key_dir, 0, 0)
    os.chmod(key_dir, 0o755)

    exec_dir = key_dir / f"{key_id}-exec"
    exec_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(exec_dir, 0, 0)
    os.chmod(exec_dir, 0o700)

    master_priv = exec_dir / "v4_master_id_ed25519"
    master_pub = exec_dir / "v4_master_id_ed25519.pub"
    if not master_priv.exists():
        subprocess.run(
            ["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", KEY_COMMENT, "-f", str(master_priv)],
            check=True,
        )
    os.chown(master_priv, 0, 0)
    os.chmod(master_priv, 0o600)
    os.chown(master_pub, 0, 0)
    os.chmod(master_pub, 0o644)

    priv_bytes = master_priv.read_bytes()
    pub_text = normalize_managed_ssh_public_key(master_pub.read_text(encoding="utf-8").strip())

    for drv in PRODUCTION_DRIVERS:
        dst = exec_dir / f"v4_{drv}_id_ed25519"
        tmp = exec_dir / f".v4_{drv}_id_ed25519.tmp"
        if tmp.exists():
            tmp.unlink()
        tmp.write_bytes(priv_bytes)
        os.chown(tmp, 0, 0)
        os.chmod(tmp, 0o600)
        tmp.replace(dst)
        st = dst.lstat()
        if st.st_nlink != 1 or st.st_uid != 0 or (st.st_mode & 0o077):
            raise RuntimeError(f"Unsafe key file {dst}")

    known_hosts = exec_dir / "known_hosts"
    if not known_hosts.exists():
        known_hosts.write_text("", encoding="utf-8")
    os.chown(known_hosts, 0, 0)
    os.chmod(known_hosts, 0o644)

    return {
        "execDir": str(exec_dir),
        "publicKey": pub_text,
        "knownHostsPath": str(known_hosts),
        "ccKeyPath": str(exec_dir / "v4_cc_id_ed25519"),
        "codexKeyPath": str(exec_dir / "v4_codex_id_ed25519"),
        "antigravityKeyPath": str(exec_dir / "v4_antigravity_id_ed25519"),
    }


REMOTE_INSTALL_SCRIPT = inspect.getsource(select_guard_controllers) + r"""
import base64, hashlib, ipaddress, json, os, pathlib, platform, pwd, re, shutil, stat, subprocess, sys, tempfile

req = json.loads(sys.stdin.read())
ctrl_sha = req["controllerSha256"]
ssh_user = req["sshUser"]
source_ips = req["sourceIps"]
ssh_port = int(req["sshPort"])
guard_ssh_port = int(req.get("guardSshPort") or ssh_port)
if not (1 <= ssh_port <= 65535) or not (1 <= guard_ssh_port <= 65535):
    raise RuntimeError(f"Invalid SSH port configuration: sshPort={ssh_port} guardSshPort={guard_ssh_port}")
pubkey_line = req["publicKey"].strip()
files = req["files"]
requested_os = str(req.get("nodeOs") or "auto").strip().lower()
requested_python = str(req.get("pythonPath") or "").strip()

assert os.getuid() == 0, "Remote installer must run as root"
detected_os = platform.system().lower()
if detected_os not in ("linux", "darwin"):
    raise RuntimeError(f"Unsupported remote OS: {detected_os}")
if requested_os not in ("auto", "linux", "darwin"):
    raise RuntimeError(f"Invalid requested nodeOs: {requested_os}")
if requested_os != "auto" and requested_os != detected_os:
    raise RuntimeError(f"Target OS mismatch: requested={requested_os} detected={detected_os}")
node_os = detected_os

# Fail fast BEFORE modifying /opt/openclaude or ~/.ssh/authorized_keys if host ed25519 key is missing/invalid.
host_key_path = pathlib.Path("/etc/ssh/ssh_host_ed25519_key.pub")
if not host_key_path.is_file() or host_key_path.is_symlink():
    raise RuntimeError(f"Missing or unsafe SSH host key: {host_key_path}")
host_ed25519_pub = host_key_path.read_text(encoding="utf-8").strip()
if any(ch in host_ed25519_pub for ch in ("\x00", "\r", "\n")):
    raise RuntimeError(f"Invalid control character in SSH host key: {host_key_path}")
host_key_parts = host_ed25519_pub.split()
if len(host_key_parts) < 2 or host_key_parts[0] != "ssh-ed25519" or len(base64.b64decode(host_key_parts[1], validate=True)) < 16:
    raise RuntimeError(f"Malformed SSH host ed25519 public key: {host_key_path}")
host_ed25519_pair = f"{host_key_parts[0]} {host_key_parts[1]}"

DARWIN_PY_RE = re.compile(
    r"^/(?:usr/bin/python3"
    r"|opt/homebrew/bin/python3(?:\.[0-9]{1,2})?"
    r"|usr/local/bin/python3(?:\.[0-9]{1,2})?"
    r"|Library/Frameworks/Python\.framework/Versions/3\.[0-9]{1,2}/bin/python3(?:\.[0-9]{1,2})?"
    r"|opt/openclaude/remote-driver/bin/python3)\Z"
)
MANAGED_V4_CMD_RE = re.compile(r'command="/[^"]+/python3(?:\.[0-9]{1,2})? -I -B /opt/openclaude/remote-driver/')

pw = pwd.getpwnam(ssh_user)
user_home = pathlib.Path(pw.pw_dir)

def _verify_usable_python(cand):
    if not cand or any(ch in cand for ch in ("\x00", "\r", "\n")):
        return False
    if not (os.path.isfile(cand) and os.access(cand, os.X_OK)):
        return False
    try:
        real_cand = os.path.realpath(cand)
        st = os.stat(real_cand)
        run_kwargs = {
            "stdin": subprocess.DEVNULL,
            "capture_output": True,
            "text": True,
            "timeout": 10,
            "check": False,
        }
        # Never execute a non-root-owned Python (e.g. Homebrew) as root even for version probing.
        if os.getuid() == 0 and pw.pw_uid != 0 and (st.st_uid != 0 or bool(st.st_mode & 0o022)):
            run_kwargs["user"] = pw.pw_uid
            run_kwargs["group"] = pw.pw_gid
            run_kwargs["extra_groups"] = [pw.pw_gid]
        r = subprocess.run(
            [cand, "-I", "-B", "-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')"],
            **run_kwargs,
        )
        if r.returncode != 0:
            return False
        parts = r.stdout.strip().split(".")
        return len(parts) >= 2 and (int(parts[0]), int(parts[1])) >= (3, 9)
    except Exception:
        return False

if node_os == "linux":
    if requested_python and requested_python != "/usr/bin/python3":
        raise RuntimeError(f"Linux nodes require /usr/bin/python3 (got {requested_python})")
    resolved_python = "/usr/bin/python3"
    if not _verify_usable_python(resolved_python):
        raise RuntimeError("Linux /usr/bin/python3 >= 3.9 is not usable")
else:
    if requested_python:
        if not DARWIN_PY_RE.fullmatch(requested_python):
            raise RuntimeError(f"Darwin pythonPath not allowed: {requested_python}")
        if not _verify_usable_python(requested_python):
            raise RuntimeError(f"Requested Darwin pythonPath is not usable (>= 3.9): {requested_python}")
        resolved_python = requested_python
    else:
        resolved_python = ""
        for cand in ("/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"):
            if DARWIN_PY_RE.fullmatch(cand) and _verify_usable_python(cand):
                resolved_python = cand
                break
        if not resolved_python:
            raise RuntimeError("No usable non-stub Python >= 3.9 found on macOS node")

base_root = pathlib.Path("/opt/openclaude/remote-driver")
bundle_root = base_root / ctrl_sha
base_root.mkdir(mode=0o755, parents=True, exist_ok=True)
controllers = select_guard_controllers(base_root, ctrl_sha, req.get("drainControllers", []))
for p in (pathlib.Path("/opt"), pathlib.Path("/opt/openclaude"), base_root, bundle_root, bundle_root / "core", bundle_root / "drivers"):
    p.mkdir(mode=0o755, parents=True, exist_ok=True)
    os.chown(p, 0, 0)
    os.chmod(p, 0o755)

def install_file(dst, raw, mode):
    fd, tmp_s = tempfile.mkstemp(prefix="." + dst.name + ".", dir=str(dst.parent))
    try:
        os.fchmod(fd, mode)
        os.fchown(fd, 0, 0)
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_s, dst)
    finally:
        if os.path.exists(tmp_s):
            os.unlink(tmp_s)

for rel, spec in sorted(files.items()):
    install_file(bundle_root / rel, base64.b64decode(spec["b64"], validate=True), int(spec["mode"]))

actual_ctrl_sha = hashlib.sha256((bundle_root / "core/controller.py").read_bytes()).hexdigest()
assert actual_ctrl_sha == ctrl_sha, f"Controller sha mismatch: {actual_ctrl_sha} != {ctrl_sha}"

guard_cfg = {
    "version": 4,
    "user": ssh_user,
    "sourceIps": source_ips,
    "sshPort": guard_ssh_port,
    "rootPrefix": f"{user_home}/oc-remotedrv-",
    "controllers": controllers,
}
if node_os == "darwin":
    guard_cfg["os"] = "darwin"
    guard_cfg["pythonPath"] = resolved_python
install_file(bundle_root / "core/guard.json", (json.dumps(guard_cfg, indent=2) + "\n").encode(), 0o644)

for bdir in (bundle_root / "core", bundle_root / "drivers"):
    bst = bdir.lstat()
    assert stat.S_ISDIR(bst.st_mode) and bst.st_uid == 0 and not (bst.st_mode & 0o022)
    for child in list(bdir.iterdir()):
        if child.name == "__pycache__":
            shutil.rmtree(child)
            continue
        cst = child.lstat()
        assert stat.S_ISREG(cst.st_mode) and cst.st_uid == 0 and cst.st_nlink == 1 and not (cst.st_mode & 0o022), f"Unsafe child {child}"

OC_BRIDGE_ALLOWED = {
    ".claude-plugin/plugin.json",
    "hooks/hooks.json",
    "hooks/register.ts",
    "hooks/frames.ts",
}
oc_bridge_installed = False
oc_bridge_digest = None
oc_bridge_files = req.get("ocBridgeFiles")
if isinstance(oc_bridge_files, dict) and oc_bridge_files:
    if set(oc_bridge_files.keys()) != OC_BRIDGE_ALLOWED:
        raise RuntimeError(f"Unexpected ocBridgeFiles set: {sorted(oc_bridge_files.keys())}")
    bridge_base = pathlib.Path("/opt/openclaude/box-bridge-mod")
    bridge_root = bridge_base / "oc-bridge"
    for bp in (bridge_base, bridge_root, bridge_root / ".claude-plugin", bridge_root / "hooks"):
        bp.mkdir(mode=0o755, parents=True, exist_ok=True)
        os.chown(bp, 0, 0)
        os.chmod(bp, 0o755)
    h_mod = hashlib.sha256()
    for rel in sorted(OC_BRIDGE_ALLOWED):
        spec = oc_bridge_files[rel]
        raw_b = base64.b64decode(spec["b64"], validate=True)
        install_file(bridge_root / rel, raw_b, 0o644)
        h_mod.update(f"{rel}\0{len(raw_b)}\0".encode("utf-8"))
        h_mod.update(raw_b)
    # Remove any unexpected stale entries under /opt/openclaude/box-bridge-mod/oc-bridge so mod_digest stays exact.
    for p in list(bridge_root.rglob("*")):
        rel_p = p.relative_to(bridge_root).as_posix()
        if p.is_file() or p.is_symlink():
            if rel_p not in OC_BRIDGE_ALLOWED:
                p.unlink(missing_ok=True)
        elif p.is_dir() and rel_p not in (".claude-plugin", "hooks"):
            shutil.rmtree(p, ignore_errors=True)
    oc_bridge_digest = h_mod.hexdigest()
    expected_bridge_digest = req.get("ocBridgeDigest")
    if isinstance(expected_bridge_digest, str) and expected_bridge_digest and oc_bridge_digest != expected_bridge_digest:
        raise RuntimeError(f"oc-bridge digest mismatch: {oc_bridge_digest} != {expected_bridge_digest}")
    oc_bridge_installed = True

guard_py = str(bundle_root / "core/guard.py")
ALLOWED_KEY_TYPES = {
    "ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521",
    "ssh-rsa", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com",
}
def forced_line(key, guard, ips=None):
    if "\n" in key or "\r" in key or "\x00" in key:
        raise RuntimeError("Invalid control character in publicKey")
    parts = key.strip().split()
    if len(parts) < 2 or parts[0] not in ALLOWED_KEY_TYPES:
        raise RuntimeError("Unsupported or malformed SSH public key")
    if len(base64.b64decode(parts[1], validate=True)) < 16:
        raise RuntimeError("SSH public key material too short")
    origin = f'from="{",".join(ips)}",' if ips else ""
    return (
        f'{origin}command="{resolved_python} -I -B {guard}",'
        f"no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc "
        f"{parts[0]} {parts[1]} oc-rpool-v4"
    )

forced_lines = [forced_line(pubkey_line, guard_py)]
seen_keys = {pubkey_line.split()[1]}
for master in req.get("additionalMasters", []):
    key = master["publicKey"]
    ips = master["sourceIps"]
    if not ips or any("%" in ip or str(ipaddress.ip_address(ip)) != ip for ip in ips):
        raise RuntimeError("Expected literal source IPs")
    key_id = key.split()[1]
    if key_id in seen_keys:
        raise RuntimeError("Repeated master key")
    seen_keys.add(key_id)
    # Never widen the primary guard. Independent guard copies are outside the pinned core,
    # point to the same controllers and can only be reached via the source-bound forced key.
    guard = bundle_root / ("guard-" + hashlib.sha256(key_id.encode()).hexdigest() + ".py")
    forced_lines.append(forced_line(key, guard, ips))
    install_file(guard, pathlib.Path(guard_py).read_bytes(), 0o755)
    install_file(guard.with_suffix(".json"), json.dumps({**guard_cfg, "sourceIps": ips}).encode(), 0o644)

probe_line = ""
probe_key_b64 = ""
raw_probe_pub = str(req.get("probePublicKey") or "").strip()
if raw_probe_pub:
    if "\n" in raw_probe_pub or "\r" in raw_probe_pub or "\x00" in raw_probe_pub:
        raise RuntimeError("Invalid control character in probePublicKey")
    p_parts = raw_probe_pub.split()
    if len(p_parts) < 2 or p_parts[0] not in ALLOWED_KEY_TYPES:
        raise RuntimeError("Unsupported or malformed probe SSH public key")
    if len(base64.b64decode(p_parts[1], validate=True)) < 16:
        raise RuntimeError("Probe SSH public key material too short")
    probe_key_b64 = p_parts[1]
    if probe_key_b64 in seen_keys:
        raise RuntimeError("Probe SSH public key must be distinct from v4 execution public key")
    hostd_bin = f"{user_home}/.openclaude/bin/oc-remote-hostd.py"
    probe_line = (
        f'command="{resolved_python} {hostd_bin} --serve-mux",'
        f"no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc "
        f"{p_parts[0]} {p_parts[1]} oc-rpool-probe"
    )

hostd_script_b64 = req.get("hostdScriptB64")
hostd_raw_bytes = base64.b64decode(hostd_script_b64, validate=True) if isinstance(hostd_script_b64, str) and hostd_script_b64 else None

def _update_user_authorized_keys_unprivileged():
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    home_fd = os.open(str(user_home), dir_flags)
    try:
        hst = os.fstat(home_fd)
        if not stat.S_ISDIR(hst.st_mode) or hst.st_uid not in (pw.pw_uid, 0):
            raise RuntimeError("Untrusted user_home owner or mode")
        if hostd_raw_bytes is not None:
            try:
                os.mkdir(".openclaude", 0o700, dir_fd=home_fd)
            except FileExistsError:
                pass
            oc_fd = os.open(".openclaude", dir_flags, dir_fd=home_fd)
            try:
                ost = os.fstat(oc_fd)
                if not stat.S_ISDIR(ost.st_mode) or ost.st_uid != pw.pw_uid:
                    raise RuntimeError("Refusing foreign or non-directory .openclaude")
                os.fchmod(oc_fd, 0o700)
                try:
                    os.mkdir("bin", 0o700, dir_fd=oc_fd)
                except FileExistsError:
                    pass
                bin_fd = os.open("bin", dir_flags, dir_fd=oc_fd)
                try:
                    bst = os.fstat(bin_fd)
                    if not stat.S_ISDIR(bst.st_mode) or bst.st_uid != pw.pw_uid:
                        raise RuntimeError("Refusing foreign or non-directory .openclaude/bin")
                    os.fchmod(bin_fd, 0o700)
                    htmp = f".oc-remote-hostd.{os.getpid()}.{base64.urlsafe_b64encode(os.urandom(6)).decode('ascii')}.tmp"
                    hwflags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
                    hfd = os.open(htmp, hwflags, 0o700, dir_fd=bin_fd)
                    try:
                        os.fchmod(hfd, 0o700)
                        with os.fdopen(hfd, "wb") as hf:
                            hf.write(hostd_raw_bytes)
                            hf.flush()
                            os.fsync(hf.fileno())
                        os.replace(htmp, "oc-remote-hostd.py", src_dir_fd=bin_fd, dst_dir_fd=bin_fd)
                        try:
                            os.fsync(bin_fd)
                        except OSError:
                            pass
                    except Exception:
                        try:
                            os.unlink(htmp, dir_fd=bin_fd)
                        except OSError:
                            pass
                        raise
                finally:
                    os.close(bin_fd)
            finally:
                os.close(oc_fd)

        try:
            os.mkdir(".ssh", 0o700, dir_fd=home_fd)
        except FileExistsError:
            pass
        ssh_fd = os.open(".ssh", dir_flags, dir_fd=home_fd)
        try:
            sst = os.fstat(ssh_fd)
            if not stat.S_ISDIR(sst.st_mode) or sst.st_uid != pw.pw_uid:
                raise RuntimeError("Refusing foreign or non-directory .ssh")
            os.fchmod(ssh_fd, 0o700)
            existing_lines = []
            try:
                ak_fd = os.open("authorized_keys", os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=ssh_fd)
            except FileNotFoundError:
                ak_fd = -1
            if ak_fd >= 0:
                try:
                    ast = os.fstat(ak_fd)
                    if not stat.S_ISREG(ast.st_mode) or ast.st_uid != pw.pw_uid or ast.st_nlink != 1:
                        raise RuntimeError("Refusing unsafe existing authorized_keys")
                    with os.fdopen(ak_fd, "rb") as ak_f:
                        existing_lines = ak_f.read().decode("utf-8").splitlines()
                except Exception:
                    try:
                        os.close(ak_fd)
                    except OSError:
                        pass
                    raise
            def _is_v4_line(ln):
                s = ln.strip()
                return bool(s) and not s.startswith("#") and (s.endswith(" oc-rpool-v4") or bool(MANAGED_V4_CMD_RE.search(s)))
            def _is_probe_line(ln):
                s = ln.strip()
                if not s or s.startswith("#"):
                    return False
                if s.endswith(" oc-rpool-probe"):
                    return True
                return bool(probe_key_b64 and "oc-remote-hostd.py --serve-mux" in s and probe_key_b64 in s.split())
            preserved = [
                ln for ln in existing_lines
                if not _is_v4_line(ln) and not (probe_line and _is_probe_line(ln))
            ]
            all_managed_keys = set(seen_keys) | ({probe_key_b64} if probe_key_b64 else set())
            if any(all_managed_keys.intersection(ln.split()) for ln in preserved if not ln.lstrip().startswith("#")):
                raise RuntimeError("Managed master key also present in unmanaged authorized_keys")
            new_lines = [*preserved, *forced_lines, *([probe_line] if probe_line else [])]
            tmp_name = f".authorized_keys.{os.getpid()}.{base64.urlsafe_b64encode(os.urandom(6)).decode('ascii')}.tmp"
            wflags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
            tfd = os.open(tmp_name, wflags, 0o600, dir_fd=ssh_fd)
            try:
                os.fchmod(tfd, 0o600)
                with os.fdopen(tfd, "wb") as tf:
                    tf.write(("\n".join(new_lines) + "\n").encode("utf-8"))
                    tf.flush()
                    os.fsync(tf.fileno())
                os.replace(tmp_name, "authorized_keys", src_dir_fd=ssh_fd, dst_dir_fd=ssh_fd)
                try:
                    os.fsync(ssh_fd)
                except OSError:
                    pass
            except Exception:
                try:
                    os.unlink(tmp_name, dir_fd=ssh_fd)
                except OSError:
                    pass
                raise
            return len(preserved)
        finally:
            os.close(ssh_fd)
    finally:
        os.close(home_fd)

if pw.pw_uid != 0:
    r_pipe, w_pipe = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(r_pipe)
        try:
            if hasattr(os, "setgroups"):
                try:
                    os.setgroups([pw.pw_gid])
                except OSError:
                    os.setgroups([])
            if hasattr(os, "setresgid"):
                os.setresgid(pw.pw_gid, pw.pw_gid, pw.pw_gid)
            else:
                os.setgid(pw.pw_gid)
            if hasattr(os, "setresuid"):
                os.setresuid(pw.pw_uid, pw.pw_uid, pw.pw_uid)
            else:
                os.setuid(pw.pw_uid)
            os.umask(0o077)
            cnt = _update_user_authorized_keys_unprivileged()
            os.write(w_pipe, json.dumps({"ok": True, "preserved": cnt}).encode("utf-8"))
            os.close(w_pipe)
            os._exit(0)
        except Exception as exc:
            try:
                os.write(w_pipe, json.dumps({"ok": False, "error": str(exc)}).encode("utf-8"))
                os.close(w_pipe)
            except OSError:
                pass
            os._exit(1)
    os.close(w_pipe)
    child_msg = b""
    while True:
        chunk = os.read(r_pipe, 4096)
        if not chunk:
            break
        child_msg += chunk
    os.close(r_pipe)
    _, wstatus = os.waitpid(pid, 0)
    parsed_child = json.loads(child_msg.decode("utf-8")) if child_msg else {"ok": False, "error": "empty child status"}
    if not os.WIFEXITED(wstatus) or os.WEXITSTATUS(wstatus) != 0 or not parsed_child.get("ok"):
        raise RuntimeError(f"Unprivileged authorized_keys update failed: {parsed_child.get('error')}")
    preserved_count = int(parsed_child["preserved"])
else:
    preserved_count = _update_user_authorized_keys_unprivileged()

print(json.dumps({
    "ok": True,
    "bundleRoot": str(bundle_root),
    "controllerPath": str(bundle_root / "core/controller.py"),
    "guardPath": guard_py,
    "preservedAuthorizedKeyLines": preserved_count,
    "hostEd25519Pub": host_ed25519_pair,
    "nodeOs": node_os,
    "homeDir": str(user_home),
    "pythonPath": resolved_python,
    "guardSshPort": guard_ssh_port,
    "hostdInstalled": hostd_raw_bytes is not None,
    "probeKeyInstalled": bool(probe_line),
    "ocBridgeInstalled": oc_bridge_installed,
    "ocBridgeDigest": oc_bridge_digest,
}))
"""


def update_known_hosts(known_hosts_path: Path, host: str, port: int, host_ed25519_pub: str) -> str:
    host_entry_prefix = f"[{host}]:{port}" if port != 22 else host
    new_line = f"{host_entry_prefix} {host_ed25519_pub}"
    existing = known_hosts_path.read_text(encoding="utf-8").splitlines() if known_hosts_path.exists() else []
    kept = [ln for ln in existing if ln.strip() and not ln.startswith(f"{host_entry_prefix} ")]
    kept.append(new_line)
    tmp = known_hosts_path.parent / ".known_hosts.tmp"
    if tmp.exists():
        tmp.unlink()
    tmp.write_text("\n".join(kept) + "\n", encoding="utf-8")
    os.chown(tmp, 0, 0)
    os.chmod(tmp, 0o644)
    tmp.replace(known_hosts_path)

    key_b64 = host_ed25519_pub.split()[1]
    digest_b64 = base64.b64encode(hashlib.sha256(base64.b64decode(key_b64)).digest()).decode("ascii").rstrip("=")
    return f"SHA256:{digest_b64}"


def main() -> int:
    parser = argparse.ArgumentParser(description="Install pure remote-driver-v4 bundle onto a remote node or local dir.")
    parser.add_argument("--host", default="", help="Target node SSH host/IP (required unless --local-root)")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument(
        "--guard-ssh-port",
        type=int,
        default=None,
        help="Remote sshd port written to guard.json (defaults to --port; use 22 for reverse SSH tunnels)",
    )
    parser.add_argument("--ssh-user", default="box")
    parser.add_argument("--source-ip", action="append", default=[], help="Allowed master client IP(s)")
    parser.add_argument("--drain-controller-sha256", action="append", default=[],
                        help="Required outgoing/live v4 controller for stop proofs only")
    parser.add_argument("--additional-master", action="append", type=json.loads, default=[],
                        help="Independent execution master JSON: publicKey and literal sourceIps")
    parser.add_argument("--key-dir", default="/etc/openclaude/remote-pool-keys")
    parser.add_argument("--key-id", default="rpoolv4")
    parser.add_argument("--public-key", default="", help="Explicit SSH public key if not preparing host keys locally")
    parser.add_argument("--probe-public-key", default="", help="Optional SSH public key for oc-remote-hostd.py --serve-mux probe line")
    parser.add_argument("--no-install-hostd", action="store_true", help="Do not install oc-remote-hostd.py or probe authorized_keys line")
    parser.add_argument("--prepare-host-keys", action="store_true", help="Create/verify root-owned v4 SSH keys locally")
    parser.add_argument("--admin-ssh", default="", help="Shell command prefix for root python3 on target node")
    parser.add_argument("--use-sudo", action="store_true", help="Run remote installer via sudo -n python3 -I -B -")
    parser.add_argument("--node-os", choices=["auto", "linux", "darwin"], default="auto", help="Target node OS (auto|linux|darwin)")
    parser.add_argument("--python-path", default="", help="Explicit remote Python 3 path (must match OS allowlist)")
    parser.add_argument("--verify-engine", default="", help="Optional engineId (cc|codex|antigravity) to preflight")
    parser.add_argument("--local-root", default="", help="Install content-addressed bundle into a local empty directory")
    args = parser.parse_args()

    probe_pubkey = ""
    if not args.no_install_hostd:
        if args.probe_public_key:
            probe_pubkey = normalize_ssh_public_key(args.probe_public_key, comment=PROBE_KEY_COMMENT)
        elif args.key_id:
            auto_probe_pub = Path(args.key_dir) / args.key_id / "id_ed25519.pub"
            if auto_probe_pub.is_file() and not auto_probe_pub.is_symlink():
                probe_pubkey = normalize_ssh_public_key(
                    auto_probe_pub.read_text(encoding="utf-8").strip(),
                    comment=PROBE_KEY_COMMENT,
                )

    source_ips = args.source_ip or ["38.55.252.217"]
    payload = build_bundle_payload(
        args.ssh_user,
        source_ips,
        args.port,
        node_os=args.node_os,
        python_path=args.python_path,
        guard_ssh_port=args.guard_ssh_port,
        install_hostd=not args.no_install_hostd,
        probe_public_key=probe_pubkey,
    )

    payload["drainControllers"] = args.drain_controller_sha256
    if args.local_root:
        local_res = install_bundle_locally(payload, Path(args.local_root))
        print(json.dumps(local_res, indent=2))
        return 0

    if not args.host or not args.admin_ssh:
        raise RuntimeError("--host and --admin-ssh are required unless --local-root is specified")

    key_info: Dict[str, str] = {}
    if args.prepare_host_keys:
        key_info = ensure_host_exec_keydir(Path(args.key_dir), args.key_id)
        pubkey = key_info["publicKey"]
    else:
        if not args.public_key:
            raise RuntimeError("Either --prepare-host-keys or --public-key is required")
        pubkey = normalize_managed_ssh_public_key(args.public_key)
    payload["publicKey"] = pubkey
    additional_masters = normalize_additional_masters(args.additional_master, pubkey)
    payload["additionalMasters"] = additional_masters
    if probe_pubkey:
        v4_blobs = {pubkey.split()[1]} | {m["publicKey"].split()[1] for m in additional_masters}
        if probe_pubkey.split()[1] in v4_blobs:
            raise ValueError("Probe SSH public key must be distinct from v4 execution public key")

    remote_cmd_str = build_remote_bootstrap_command(args.use_sudo, args.node_os, args.python_path, REMOTE_INSTALL_SCRIPT)
    full_cmd = [*shlex.split(args.admin_ssh), remote_cmd_str]
    proc = subprocess.run(full_cmd, input=json.dumps(payload), text=True, capture_output=True, timeout=60, check=False)
    if proc.returncode != 0:
        sys.stderr.write(f"Remote install failed (rc={proc.returncode}):\n{proc.stderr}\n{proc.stdout}\n")
        return proc.returncode
    if proc.stderr.strip():
        sys.stderr.write(proc.stderr if proc.stderr.endswith("\n") else proc.stderr + "\n")

    remote_res = json.loads(proc.stdout.strip().splitlines()[-1])
    host_fp = ""
    if args.prepare_host_keys:
        host_fp = update_known_hosts(Path(key_info["knownHostsPath"]), args.host, args.port, remote_res["hostEd25519Pub"])

    remote_node_os = str(remote_res.get("nodeOs") or ("darwin" if args.node_os == "darwin" else "linux"))
    remote_home_dir = str(
        remote_res.get("homeDir")
        or (f"/Users/{args.ssh_user}" if remote_node_os == "darwin" else f"/home/{args.ssh_user}")
    )
    remote_python_path = str(remote_res.get("pythonPath") or args.python_path or "/usr/bin/python3")

    preflight_res = None
    if args.verify_engine and args.prepare_host_keys:
        drv = args.verify_engine
        key_path = Path(args.key_dir) / f"{args.key_id}-exec" / f"v4_{drv}_id_ed25519"
        kh_path = Path(key_info["knownHostsPath"])
        ctrl_path = remote_res["controllerPath"]
        task_root = f"{remote_home_dir.rstrip('/')}/oc-remotedrv-preflight-{drv}-installcheck0001"
        q = lambda s: "'" + s.replace("'", "'\\''") + "'"
        remote_cmd = " ".join(q(x) for x in [remote_python_path, "-I", "-B", ctrl_path, "preflight", task_root])
        ssh_cmd = [
            "/usr/bin/ssh", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", f"UserKnownHostsFile={kh_path}", "-o", "ControlMaster=no", "-o", "ControlPath=none",
            "-T", "-p", str(args.port), "-i", str(key_path), f"{args.ssh_user}@{args.host}", remote_cmd,
        ]
        pf = subprocess.run(ssh_cmd, input=json.dumps({"engineId": drv}) + "\n", text=True, capture_output=True, timeout=30, check=False)
        if pf.returncode != 0:
            sys.stderr.write(f"v4 SSH guard preflight failed (rc={pf.returncode}): {pf.stderr} {pf.stdout}\n")
            return 5
        preflight_res = json.loads(pf.stdout.strip())

    reg = load_registry()
    print(json.dumps({
        "ok": True,
        "host": args.host,
        "port": args.port,
        "guardSshPort": payload["guardSshPort"],
        "nodeOs": remote_node_os,
        "homeDir": remote_home_dir,
        "pythonPath": remote_python_path,
        "controllerSha256": payload["controllerSha256"],
        "coreDigest": payload["coreDigest"],
        "driverDigests": {k: compute_driver_digest(reg[k], AGENT_REMOTE_DIR)[0] for k in PRODUCTION_DRIVERS},
        "hostKeyFp": host_fp,
        "keyInfo": key_info,
        "remote": remote_res,
        "preflight": preflight_res,
    }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
