#!/usr/bin/env python3
"""Idempotent, allowlist-driven remote-driver-v4 bundle sync for non-prod nodes.

Optional per-node additionalMasters: [{"publicKey": "ssh-ed25519 ...", "sourceIps": ["192.0.2.1"]}].
Each execution-only master has its own source-bound guard; never install from that master.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from typing import Any, Callable, Dict, List, Optional, Tuple

AGENT_REMOTE_DIR = Path(__file__).resolve().parent
INSTALL_V4_NODE_PATH = AGENT_REMOTE_DIR / "install-v4-node.py"

DEFAULT_CONFIG_PATH = "/etc/openclaude/remote-v4-sync-nodes.json"
DEFAULT_STATE_PATH = "/var/lib/openclaude/remote-v4-sync-state.json"

BLOCKED_HOSTS = frozenset({"186.244.238.121"})
BLOCKED_LABEL_SUBSTRINGS = ("kl-mirror", "prod")

InstallerRunner = Callable[[List[str]], Tuple[int, str, str]]


def _load_installer_module():
    spec = importlib.util.spec_from_file_location("install_v4_node", INSTALL_V4_NODE_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load installer module: {INSTALL_V4_NODE_PATH}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def compute_bundle_stamp(*, agent_remote_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Compute the deterministic content stamp of the current v4 bundle."""
    installer = _load_installer_module()
    payload = installer.build_bundle_payload(
        "box",
        ["127.0.0.1"],
        22,
        agent_remote_dir=agent_remote_dir,
    )
    stamp_material: Dict[str, Any] = {
        "controllerSha256": payload["controllerSha256"],
        "coreDigest": payload["coreDigest"],
        "driverDigests": payload["driverDigests"],
    }
    if payload.get("hostdSha256"):
        stamp_material["hostdSha256"] = payload["hostdSha256"]
    if payload.get("ocBridgeDigest"):
        stamp_material["ocBridgeDigest"] = payload["ocBridgeDigest"]
    bundle_stamp = hashlib.sha256(
        json.dumps(stamp_material, sort_keys=True).encode("utf-8")
    ).hexdigest()
    return {
        "bundleStamp": bundle_stamp,
        "controllerSha256": payload["controllerSha256"],
        "coreDigest": payload["coreDigest"],
        "driverDigests": payload["driverDigests"],
    }


def _resolve_guard_ssh_port(node: Dict[str, Any], port: int) -> int:
    raw = node.get("guardSshPort")
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return port
    if isinstance(raw, bool):
        raise ValueError(f"Invalid guardSshPort: {raw!r}")
    try:
        guard_port = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid guardSshPort: {raw!r}") from exc
    if not (1 <= guard_port <= 65535):
        raise ValueError(f"Invalid guardSshPort: {guard_port!r} (expected 1..65535)")
    return guard_port


def compute_node_config_stamp(node: Dict[str, Any]) -> str:
    """Hash per-node install parameters so config edits always trigger re-sync."""
    port = int(node.get("port") or 22)
    guard_port = _resolve_guard_ssh_port(node, port)
    material = {
        "drainPinPolicy": 1,
        "host": str(node.get("host") or "").strip(),
        "port": port,
        "guardSshPort": guard_port,
        "sshUser": str(node.get("sshUser") or "box").strip(),
        "nodeOs": str(node.get("nodeOs") or "auto").strip().lower(),
        "pythonPath": str(node.get("pythonPath") or "").strip(),
        "sourceIps": [str(ip).strip() for ip in (node.get("sourceIps") or []) if str(ip).strip()],
        "probePublicKey": str(node.get("probePublicKey") or "").strip(),
        "noInstallHostd": bool(node.get("noInstallHostd", False)),
    }
    return hashlib.sha256(json.dumps(material, sort_keys=True).encode("utf-8")).hexdigest()


def validate_node_allowed(node: Dict[str, Any]) -> None:
    """Reject any production / kl-mirror node unconditionally."""
    label = str(node.get("label") or "").strip()
    host = str(node.get("host") or "").strip()
    admin_ssh = str(node.get("adminSsh") or "").strip()
    label_lower = label.lower()

    for forbidden in BLOCKED_LABEL_SUBSTRINGS:
        if forbidden in label_lower:
            raise ValueError(
                f"Blocked production node label {label!r} (matched forbidden token {forbidden!r})"
            )
    if host in BLOCKED_HOSTS:
        raise ValueError(f"Blocked production node host {host!r}")
    for blocked_host in BLOCKED_HOSTS:
        if blocked_host in admin_ssh:
            raise ValueError(f"Blocked production host {blocked_host!r} referenced in adminSsh")


def build_install_command(
    node: Dict[str, Any],
    *,
    installer_path: Path = INSTALL_V4_NODE_PATH,
) -> List[str]:
    """Build the `install-v4-node.py` invocation for a single node config entry."""
    host = str(node.get("host") or "").strip()
    port = int(node.get("port") or 22)
    ssh_user = str(node.get("sshUser") or "box").strip()
    admin_ssh = str(node.get("adminSsh") or "").strip()
    if not host or not admin_ssh:
        raise ValueError("Node entry requires non-empty 'host' and 'adminSsh'")

    cmd = [
        sys.executable,
        "-I",
        "-B",
        str(installer_path),
        "--host",
        host,
        "--port",
        str(port),
        "--ssh-user",
        ssh_user,
    ]
    if node.get("guardSshPort") is not None and str(node.get("guardSshPort")).strip() != "":
        guard_port = _resolve_guard_ssh_port(node, port)
        cmd.extend(["--guard-ssh-port", str(guard_port)])
    for ip in node.get("sourceIps") or []:
        ip_str = str(ip).strip()
        if ip_str:
            cmd.extend(["--source-ip", ip_str])

    key_dir = str(node.get("keyDir") or "").strip()
    if key_dir:
        cmd.extend(["--key-dir", key_dir])

    key_id = str(node.get("keyId") or "").strip()
    if key_id:
        cmd.extend(["--key-id", key_id])

    public_key = str(node.get("publicKey") or "").strip()
    if public_key:
        cmd.extend(["--public-key", public_key])
    elif key_id:
        cmd.append("--prepare-host-keys")
    else:
        raise ValueError("Node entry requires 'keyId' (for --prepare-host-keys) or explicit 'publicKey'")

    probe_public_key = str(node.get("probePublicKey") or "").strip()
    if probe_public_key:
        cmd.extend(["--probe-public-key", probe_public_key])
    if bool(node.get("noInstallHostd")):
        cmd.append("--no-install-hostd")

    if "additionalMasters" in node:
        masters = _load_installer_module().normalize_additional_masters(node["additionalMasters"], public_key)
        for master in masters:
            cmd.extend(["--additional-master", json.dumps(master, sort_keys=True)])

    cmd.extend(["--admin-ssh", admin_ssh])
    if bool(node.get("useSudo")):
        cmd.append("--use-sudo")

    node_os = str(node.get("nodeOs") or "").strip().lower()
    if node_os:
        if node_os not in ("auto", "linux", "darwin"):
            raise ValueError(f"Unsupported nodeOs {node_os!r} (expected auto|linux|darwin)")
        cmd.extend(["--node-os", node_os])

    python_path = str(node.get("pythonPath") or "").strip()
    if python_path:
        cmd.extend(["--python-path", python_path])

    verify_engine = str(node.get("verifyEngine") or "").strip()
    if verify_engine:
        cmd.extend(["--verify-engine", verify_engine])

    return cmd


def load_sync_state(state_path: Path) -> Dict[str, Any]:
    if not state_path.exists():
        return {"version": 1, "nodes": {}}
    raw = json.loads(state_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        return {"version": 1, "nodes": {}}
    nodes = raw.get("nodes")
    if not isinstance(nodes, dict):
        nodes = {}
    return {"version": int(raw.get("version") or 1), "nodes": dict(nodes)}


def save_sync_state_atomic(state_path: Path, state: Dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{state_path.name}.", dir=str(state_path.parent))
    try:
        os.fchmod(fd, 0o644)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2, sort_keys=True)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, state_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def _default_installer_runner(cmd: List[str]) -> Tuple[int, str, str]:
    proc = subprocess.run(cmd, text=True, capture_output=True, timeout=120, check=False)
    return proc.returncode, proc.stdout, proc.stderr


def selfhost_drain_pins(host: str, port: int, user: str) -> List[str]:
    """Pin the immutable target of every unreleased v4 binding, including unknown.

    Do not use the node's current controller column: a reconnect or node change
    must not redirect an older generation's stop proof. No credentials leave PG.
    """
    query = """
        SELECT DISTINCT b.recovery_spec#>>'{spec,controllerSha256}'
        FROM remote_agent_bindings b
        JOIN remote_agent_nodes n ON n.id=b.node_id
        WHERE b.remote_protocol_version=4 AND b.state<>'released'
          AND COALESCE(b.recovery_spec#>>'{sshTarget,host}', n.ssh_host)=:'host'
          AND COALESCE(b.recovery_spec#>>'{sshTarget,port}', n.ssh_port::text)=:'port'
          AND COALESCE(b.recovery_spec#>>'{sshTarget,user}', n.ssh_user)=:'user'
        ORDER BY 1;
    """
    cmd = ["/usr/sbin/runuser", "-u", "postgres", "--", "/usr/bin/psql",
           "-XAtqw", "-v", "ON_ERROR_STOP=1", "-d", "openclaude_v5_selfhost",
           "-v", f"host={host}", "-v", f"port={port}", "-v", f"user={user}"]
    result = subprocess.run(cmd, input=query, text=True, capture_output=True, timeout=10, check=True)
    pins = result.stdout.splitlines()
    if not all(re.fullmatch(r"[0-9a-f]{64}", item) for item in pins):
        raise RuntimeError("Missing or invalid live v4 controller digest")
    return pins


def sync_nodes(
    config_path: Path,
    state_path: Path,
    *,
    node_filter: Optional[str] = None,
    force: bool = False,
    dry_run: bool = False,
    installer_runner: Optional[InstallerRunner] = None,
    agent_remote_dir: Optional[Path] = None,
    installer_path: Path = INSTALL_V4_NODE_PATH,
    drain_pin_reader: Optional[Callable[[str, int, str], List[str]]] = None,
) -> Tuple[int, Dict[str, Any]]:
    if not config_path.is_file():
        return 0, {"ok": True, "skipped": "config_not_found", "results": []}

    config_doc = json.loads(config_path.read_text(encoding="utf-8"))
    raw_nodes = config_doc.get("nodes") if isinstance(config_doc, dict) else None
    if not isinstance(raw_nodes, list):
        raise ValueError(f"Invalid sync config (expected object with 'nodes' list): {config_path}")

    stamp_info = compute_bundle_stamp(agent_remote_dir=agent_remote_dir)
    bundle_stamp = stamp_info["bundleStamp"]

    if node_filter:
        target_nodes = [
            n for n in raw_nodes if isinstance(n, dict) and str(n.get("label") or "").strip() == node_filter
        ]
        if not target_nodes:
            return 1, {
                "ok": False,
                "error": f"Node {node_filter!r} not found in {config_path}",
                "bundleStamp": bundle_stamp,
                "results": [],
            }
    else:
        target_nodes = list(raw_nodes)

    state = load_sync_state(state_path)
    runner = installer_runner or _default_installer_runner
    results: List[Dict[str, Any]] = []
    has_failures = False

    for idx, node in enumerate(target_nodes):
        if not isinstance(node, dict):
            has_failures = True
            results.append({
                "label": f"index-{idx}",
                "host": "",
                "status": "failed",
                "ok": False,
                "error": "Node entry must be a JSON object",
            })
            continue

        label = str(node.get("label") or node.get("host") or f"index-{idx}").strip()
        host = str(node.get("host") or "").strip()
        port = int(node.get("port") or 22)
        ssh_user = str(node.get("sshUser") or "box").strip()

        try:
            validate_node_allowed(node)
        except ValueError as exc:
            has_failures = True
            results.append({
                "label": label,
                "host": host,
                "status": "blocked",
                "ok": False,
                "error": str(exc),
            })
            continue

        if node.get("enabled") is False:
            results.append({
                "label": label,
                "host": host,
                "status": "skipped_disabled",
                "ok": True,
                "bundleStamp": bundle_stamp,
            })
            continue

        prev_entry = state["nodes"].get(label) or {}
        if not isinstance(prev_entry, dict):
            prev_entry = {}
        try:
            guard_port = _resolve_guard_ssh_port(node, port)
            config_stamp = compute_node_config_stamp(node)
        except ValueError as exc:
            has_failures = True
            results.append({
                "label": label,
                "host": host,
                "status": "failed",
                "ok": False,
                "error": str(exc),
            })
            continue
        # Changes or removal of a shared master's key/IP must not wait for a bundle bump.
        # Avoid re-installing existing, unshared nodes merely because they lack this stamp.
        access_stamp = None
        if node.get("additionalMasters", []) != []:
            access_stamp = hashlib.sha256(json.dumps({
                k: node.get(k) for k in ("sourceIps", "publicKey", "keyId", "additionalMasters")
            }, sort_keys=True).encode()).hexdigest()
        is_up_to_date = (
            prev_entry.get("bundleStamp") == bundle_stamp
            and prev_entry.get("accessStamp") == access_stamp
            and prev_entry.get("configStamp") == config_stamp
            and prev_entry.get("host") in (None, host)
            and prev_entry.get("port") in (None, port)
            and prev_entry.get("sshUser") in (None, ssh_user)
        )
        if is_up_to_date and not force:
            results.append({
                "label": label,
                "host": host,
                "status": "skipped_up_to_date",
                "ok": True,
                "bundleStamp": bundle_stamp,
            })
            continue

        try:
            cmd = build_install_command(node, installer_path=installer_path)
            # Keep the prior primary even if another lane starts after the snapshot.
            pins = []
            if (prev_entry.get("host") == host and prev_entry.get("port") == port
                    and prev_entry.get("sshUser") == ssh_user and prev_entry.get("controllerSha256")):
                pins.append(prev_entry["controllerSha256"])
            if drain_pin_reader:
                pins.extend(drain_pin_reader(host, port, ssh_user))
            if not all(isinstance(d, str) and re.fullmatch(r"[0-9a-f]{64}", d) for d in pins):
                raise ValueError("Invalid prior controller digest")
            for digest in dict.fromkeys(pins):
                if digest != stamp_info["controllerSha256"]:
                    cmd.extend(["--drain-controller-sha256", digest])
        except ValueError as exc:
            has_failures = True
            results.append({
                "label": label,
                "host": host,
                "status": "failed",
                "ok": False,
                "error": str(exc),
            })
            continue
        except (RuntimeError, OSError, subprocess.SubprocessError):
            has_failures = True
            results.append({
                "label": label, "host": host, "status": "failed", "ok": False,
                "error": "Live drain controllers unverified; previous guard retained",
            })
            continue

        if dry_run:
            results.append({
                "label": label,
                "host": host,
                "status": "dry_run",
                "ok": True,
                "wouldSync": True,
                "bundleStamp": bundle_stamp,
                "forced": bool(force),
                "command": cmd,
            })
            continue

        try:
            rc, stdout, stderr = runner(cmd)
        except Exception as exc:  # noqa: BLE001
            has_failures = True
            results.append({
                "label": label,
                "host": host,
                "status": "failed",
                "ok": False,
                "error": str(exc),
            })
            continue

        if rc != 0:
            has_failures = True
            err_msg = (stderr or stdout or f"install-v4-node.py exited with {rc}").strip()
            results.append({
                "label": label,
                "host": host,
                "status": "failed",
                "ok": False,
                "returncode": rc,
                "error": err_msg[:1000],
            })
            continue

        remote_meta: Any = None
        stdout_lines = [ln for ln in (stdout or "").strip().splitlines() if ln.strip()]
        if stdout_lines:
            try:
                remote_meta = json.loads("\n".join(stdout_lines))
            except json.JSONDecodeError:
                try:
                    remote_meta = json.loads(stdout_lines[-1])
                except json.JSONDecodeError:
                    remote_meta = None

        state["nodes"][label] = {
            "label": label,
            "host": host,
            "port": port,
            "guardSshPort": guard_port,
            "sshUser": ssh_user,
            "bundleStamp": bundle_stamp,
            "accessStamp": access_stamp,
            "configStamp": config_stamp,
            "controllerSha256": stamp_info["controllerSha256"],
            "coreDigest": stamp_info["coreDigest"],
            "driverDigests": stamp_info["driverDigests"],
            "syncedAt": datetime.now(timezone.utc).isoformat(),
        }
        save_sync_state_atomic(state_path, state)

        entry: Dict[str, Any] = {
            "label": label,
            "host": host,
            "status": "synced",
            "ok": True,
            "bundleStamp": bundle_stamp,
            "forced": bool(force),
        }
        if remote_meta is not None:
            entry["installerOutput"] = remote_meta
        results.append(entry)

    summary: Dict[str, Any] = {
        "ok": not has_failures,
        "bundleStamp": bundle_stamp,
        "controllerSha256": stamp_info["controllerSha256"],
        "coreDigest": stamp_info["coreDigest"],
        "driverDigests": stamp_info["driverDigests"],
        "dryRun": bool(dry_run),
        "force": bool(force),
        "results": results,
    }
    return (1 if has_failures else 0), summary


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Idempotently sync remote-driver-v4 bundles to allowlisted non-prod nodes."
    )
    parser.add_argument("--config", default=DEFAULT_CONFIG_PATH, help="Path to node allowlist JSON config")
    parser.add_argument("--state-file", default=DEFAULT_STATE_PATH, help="Path to local sync state JSON")
    parser.add_argument("--node", default="", help="Sync only the node matching this label")
    parser.add_argument("--force", action="store_true", help="Sync even if bundleStamp matches state")
    parser.add_argument("--dry-run", action="store_true", help="Evaluate stamp/guard without calling installer")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON summary")
    args = parser.parse_args(argv)

    rc, summary = sync_nodes(
        Path(args.config),
        Path(args.state_file),
        node_filter=args.node.strip() or None,
        force=bool(args.force),
        dry_run=bool(args.dry_run),
        drain_pin_reader=selfhost_drain_pins if Path("/var/lib/openclaude-v5-selfhost").is_dir() else None,
    )

    if summary.get("skipped") == "config_not_found":
        print(json.dumps(summary))
        return rc

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        print(
            f"[sync-v4-nodes] ok={summary.get('ok')} bundleStamp={summary.get('bundleStamp', '')} "
            f"dryRun={summary.get('dryRun', False)}"
        )
        if summary.get("error"):
            sys.stderr.write(f"[sync-v4-nodes] ERROR: {summary['error']}\n")
        for item in summary.get("results") or []:
            err = f" error={item['error']}" if item.get("error") else ""
            print(f"  - {item.get('label')} ({item.get('host')}): {item.get('status')}{err}")

    return rc


if __name__ == "__main__":
    sys.exit(main())
