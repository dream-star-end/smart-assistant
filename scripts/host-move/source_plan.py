#!/usr/bin/env python3
"""Owner-facing source preflight. This is NOT an executable handoff plan."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from inspect_source import collect_inventory, run, when
from self_node import SELF_SQL

LIVE = Path("/opt/openclaude/openclaude-v5-selfhost-live")
DOMAIN = "oc-v5-source-preflight/v1"
TIERS = ("core", "coreOffsite", "full")


def tier(data):
    # Never copy free-form status, filenames, paths, provider errors or object IDs.
    result = data["latest"]
    if result not in ("ok", "skipped_over_cap", "skipped_deploy_busy", "skipped_low_disk"):
        result = "unavailable"
    stamp = data["lastOkAt"]
    return {"result": result, "fresh": data["fresh"], "passed": data["pass"],
            "lastOkAt": (dt.datetime.fromtimestamp(when(stamp), dt.timezone.utc).isoformat()
                         if stamp else None), "receiptPresent": data["ciphertextReceipt"]}


def project(raw, commit, single):
    if not re.fullmatch("[a-f0-9]{40}", commit):
        raise ValueError("missing release identity")
    db, vol = raw["database"], raw["volumes"]
    backups = {k: tier(raw["backup"][k]) for k in TIERS}
    issues = [k for k in TIERS if not backups[k]["passed"]]
    if not backups["full"]["receiptPresent"]:
        issues.append("full_receipt")
    if vol["issues"]:
        issues.append("volumes")
    if not single:
        issues.append("topology")
    # Change detector, not planSha256: intentionally omit busy/idle transitions,
    # sizes, timestamps of this inspection, and transient backup state.
    scope = [DOMAIN, raw["source"], commit, db["name"], db["server"],
             vol["metadataDigest"], vol["issues"], vol["excludedDeleted"],
             db["neverInstalled"], db["otherDatabases"], single,
             raw["localSqliteCandidates"], raw["commercialBackupTimerActive"]]
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {
        "domain": DOMAIN, "capturedAt": raw["capturedAt"], "release": commit,
        "scopeDigest": digest, "canCutover": False, "issues": issues,
        "databaseBytes": db["bytes"], "otherDatabases": db["otherDatabases"],
        "dockerFreeGiB": raw["freeGiB"], "localSqliteCandidates": raw["localSqliteCandidates"],
        "commercialBackupTimerActive": raw["commercialBackupTimerActive"],
        "neverInstalled": db["neverInstalled"],
        "volumes": {k: vol[k] for k in ("installedUsers", "noActiveContainer", "excludedDeleted",
                                       "expected", "observed", "issues")},
        "backup": backups, "logicalWal": db["wal"] == "logical",
        "identityGaps": db["identityGaps"],
        "requires": ["dependencies", "registered_target", "isolated_restore",
                     "single_writer_fence", "owner_approval"],
    }


def preflight():
    if os.getuid() != 0 or os.geteuid() != 0 or not LIVE.is_symlink():
        raise ValueError("unsupported host")
    root = LIVE.resolve(strict=True)
    if Path(__file__).resolve() != root / "scripts/host-move/source_plan.py":
        raise ValueError("not the live inspector")
    commit = json.loads((root / ".complete").read_bytes())["sourceCommit"]
    raw = collect_inventory()
    sql = ("BEGIN READ ONLY; SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='5s';"
           "SELECT count(*) FROM (" + SELF_SQL + ") AS eligible; ROLLBACK;")
    count = run("runuser", "-u", "postgres", "--", "psql", "-XqAtw", "-v", "ON_ERROR_STOP=1",
                "-h", "/var/run/postgresql", "-p", "5432", "-d", "openclaude_v5_selfhost",
                "-c", sql).strip()
    if count not in ("0", "1") or LIVE.resolve(strict=True) != root or raw["release"] != root.name:
        raise ValueError("inconsistent inspection")
    return project(raw, commit, count == "1")


if __name__ == "__main__":
    try:
        if sys.argv[1:] != ["--selfhost"]:
            raise ValueError("unexpected arguments")
        print(json.dumps(preflight(), separators=(",", ":"), allow_nan=False))
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        print("Source inspection incomplete", file=sys.stderr)
        sys.exit(1)
