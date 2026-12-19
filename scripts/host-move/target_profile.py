"""Local fact collection and scope binding for an offline target admission."""
import json
import os
from pathlib import Path
import platform
import re
import subprocess as sp
import time

from machine_identity import DOMAIN, identity
import outbox_proof
import cron_proof
import cron_window_proof
from database_proof import TABLES, valid_scope
from snapshot import canonical, check, digest, private_dir, read_metadata, verify
from restore_lab import BIN, ENV, FLOOR

PORTS = (80, 443, 5432, 6379, 18790, 18795, 18892, 18893, 18894, 18898, 18899)
HOST_PATHS = ("/opt/openclaude/openclaude-v5-selfhost-live", "/opt/openclaude/openclaude-v5",
              "/etc/openclaude/commercial-v5.env", "/etc/openclaude/commercial-v5-selfhost.env",
              "/var/lib/openclaude-v5-selfhost", "/var/lib/openclaude-v5")
TOOLS = ("/usr/bin/rsync", "/usr/bin/bwrap", "/usr/bin/openssl", "/usr/bin/python3",
         *(BIN + "/" + name for name in ("initdb", "pg_restore", "pg_ctl", "psql", "createdb")))


def public_pin(path):
    read_metadata(path)
    der = sp.check_output(["/usr/bin/openssl", "pkey", "-pubin", "-in", str(path),
                           "-outform", "DER"], stderr=sp.DEVNULL, timeout=5, env=ENV)
    check(len(der) == 44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),
          "only Ed25519 keys supported")
    return digest(der)


def service_conflicts():
    conflicts = []
    for path in HOST_PATHS:
        if os.path.lexists(path):
            conflicts.append("existing_instance")
            break
    if any(Path("/var/lib/postgresql").glob("*/*/PG_VERSION")):
        conflicts.append("existing_pg_cluster")
    for family in ("tcp", "tcp6", "udp", "udp6"):
        table = Path("/proc/net", family)
        if not table.exists() and family.endswith("6"):
            continue
        for row in table.read_text().splitlines()[1:]:
            fields = row.split()
            port = int(fields[1].split(":")[1], 16)
            if port in PORTS and (fields[3] == "0A" or family.startswith("udp")):
                conflicts.append(f"busy_port_{port}")
    if os.path.exists("/run/docker.sock"):
        for args in (["volume", "ls", "--format", "{{.Name}}"],
                     ["ps", "-a", "--format", "{{.Names}}"]):
            output = sp.check_output(["/usr/bin/docker", "--host", "unix:///run/docker.sock",
                                      *args], env=ENV, stderr=sp.DEVNULL, text=True, timeout=15)
            if any(name.startswith("oc-v5-") for name in output.splitlines()):
                conflicts.append("existing_v5_docker_resources")
    else:
        conflicts.append("docker_unverified")
    return sorted(set(conflicts))


def profile(root, runtime=None):
    private_dir(root)
    st = root.stat()
    fs = os.statvfs(root)
    os_info = platform.freedesktop_os_release()
    def tool(x):
        if runtime and (x == "/usr/bin/rsync" or "postgresql/" in x):
            return runtime / x[1:]
        return Path(x)
    missing = [Path(x).name for x in TOOLS if not os.access(tool(x), os.X_OK)]
    if not tool("/usr/share/postgresql/16/extension/pgcrypto.control").is_file():
        missing.append("pgcrypto")
    return {
        "target": identity(), "arch": platform.machine(), "os": os_info.get("ID"),
        "osVersion": os_info.get("VERSION_ID"), "missing": missing,
        "root": str(root), "rootDevice": st.st_dev, "rootInode": st.st_ino,
        "freeBytes": fs.f_bavail * fs.f_frsize, "freeInodes": fs.f_favail,
        "conflicts": service_conflicts(), "canCutover": False,
    }


def eligible(facts, mode, source, byte_count, inodes):
    check(facts["os"] == "ubuntu" and facts["osVersion"] == "24.04"
          and facts["arch"] == "x86_64", "target os or architecture unsupported")
    check(not facts["missing"], "missing prerequisites")
    check(facts["freeBytes"] >= byte_count and facts["freeInodes"] >= inodes, "target capacity")
    check(mode in ("rehearsal", "standby"), "unknown target mode")
    if mode == "standby":
        check(re.fullmatch("[0-9a-f]{64}", source) and source != facts["target"], "source identity")
        check(not facts["conflicts"], "occupied target")


def baseline(raw):
    b = json.loads(raw)
    check(set(b) == {"rows", "pgBytes", "arch", "pgMajor", "checkpoint", "contentSha256", "scope",
                    "dataSha256", "sourceContentSha256"}
          and b["arch"] == "x86_64" and b["pgMajor"] == 16, "wrong baseline")
    check(all(re.fullmatch("[0-9a-f]{64}", b[k]) for k in ("dataSha256", "sourceContentSha256",
          "contentSha256")), "missing content proof")
    check(type(b["pgBytes"]) is int and b["pgBytes"] > 0, "missing database size")
    check(isinstance(b["rows"], dict) and set(b["rows"]) == set((*TABLES, "sequences")) and
          all(type(n) is int and n >= 0 for n in b["rows"].values()), "invalid row counts")
    check(valid_scope(b["scope"], b["rows"]), "full relation proof required")
    return b


def target_spec(args, facts, expires):
    check(type(expires) is int and int(time.time()) < expires <= int(time.time()) + 86400,
          "approval lifetime")
    files = (args.context, args.baseline, args.publisher, args.authority)
    for path in files:
        check(not path.resolve().is_relative_to(args.bundle) and
              not path.resolve().is_relative_to(args.root), "untrusted input location")
    check(not args.bundle.is_relative_to(args.root) and not args.root.is_relative_to(args.bundle),
          "overlapping target")
    check(args.bundle.resolve() == args.bundle, "bundle alias")
    ctx = json.loads(read_metadata(args.context))
    b = baseline(read_metadata(args.baseline))
    check(b["checkpoint"] == ctx["checkpoint"], "mixed baseline")
    check(ctx["target"] == facts["target"], "target changed")
    authority = public_pin(args.authority)
    publisher = public_pin(args.publisher)
    check(authority != publisher, "independent authority required")
    manifest = verify(args.bundle, ctx, args.publisher, args.runtime)
    recorded = json.loads(read_metadata(args.bundle / "manifest"))["inventory"]
    # Copy, possible replacement of the largest file, database, WAL/index
    # build and the permanent host safety reserve. Never depend on compression.
    budget = 2 * recorded["bytes"] + 3*b["pgBytes"] + FLOOR + (1 << 30)
    inodes = recorded["entries"] * 2 + 65536
    # Enforce the full signed budget on first admission. When resuming,
    # don't reserve the already copied bytes twice. A matching job hash on
    # a private, committed record is still mandatory before any writes.
    existing = args.root / "state.json"
    occupied = existing.exists() and (args.root / "snapshot").is_dir()
    eligible(facts, args.mode, ctx["source"],
             budget - recorded["bytes"] if occupied else budget,
             inodes - recorded["entries"] if occupied else inodes)
    cron = cron_proof.inspect(args.bundle/"payload", ctx, manifest)
    window = cron_window_proof.attachment(args, ctx, manifest, cron, publisher)
    return {**args.kit_scope, **window, "domain": DOMAIN, "mode": args.mode, "edition": ctx["edition"],
            "source": ctx["source"], "checkpoint": ctx["checkpoint"], "release": ctx["release"],
            "planSha256": ctx["planSha256"], "fenceSha256": ctx["fenceSha256"],
            "manifestSha256": manifest, "contextSha256": digest(canonical(ctx)),
            "outbox": outbox_proof.inspect(args.bundle/"payload", ctx)[0],
            "cron": cron,
            "baselineSha256": digest(canonical(b)), "authority": authority, "publisher": publisher,
            "identity": {k: facts[k] for k in ("target", "arch", "os", "osVersion", "root",
                                               "rootDevice", "rootInode")},
            "requiredBytes": budget, "requiredInodes": inodes, "expires": expires}, ctx, b


def authorize(args, facts):
    for path in (args.request, args.signature):
        check(not path.resolve().is_relative_to(args.bundle) and
              not path.resolve().is_relative_to(args.root), "untrusted approval location")
    raw = read_metadata(args.request)
    check(len(read_metadata(args.signature)) == 64, "signature length")
    sp.run(["/usr/bin/openssl", "pkeyutl", "-verify", "-pubin", "-rawin",
            "-inkey", str(args.authority), "-in", str(args.request),
            "-sigfile", str(args.signature)], env=ENV, timeout=10, check=True,
           stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    # Bind the verified bytes to a fresh read of the target and the bundle.
    check(raw == read_metadata(args.request), "approval changed")
    spec, ctx, b = target_spec(args, facts, json.loads(raw)["expires"])
    check(raw == canonical(spec) + b"\n", "scope drift")
    return digest(raw), spec, ctx, b
