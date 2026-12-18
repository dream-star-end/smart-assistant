#!/usr/bin/env python3
"""Read-only V5 selfhost source inventory. Counts only; never reads user files.

Not a cutover proof. This uses the original instance's local Unix sockets.
A production operator must provide a separate, authorized commercial adapter.
"""
import collections
import datetime as dt
import hashlib
import json
import os
import platform
from pathlib import Path
import re
import socket
import subprocess
import sys

from machine_identity import identity

ROLES = ("data", "proj", "codex", "userlocal", "userconfig")
VOLUME = re.compile(r"oc-v5-([a-z]+)-u([1-9][0-9]*)")
GIB = 1 << 30
SQL = """
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='8s';
WITH latest AS (
  SELECT DISTINCT ON (user_id) user_id, host_uuid, state,
    container_internal_id IS NOT NULL AS installed,
    extract(epoch from updated_at) AS observed
  FROM agent_containers
  WHERE runtime_channel='v5' AND runtime_kind='docker'
  ORDER BY user_id, (container_internal_id IS NOT NULL) DESC, id DESC
), owners AS (
  SELECT a.user_id::text AS uid,a.host_uuid,a.state,a.installed,a.observed,
    CASE WHEN u.id IS NULL THEN 'unresolved'
         WHEN u.status='deleted' AND u.deleted_at IS NOT NULL THEN 'deleted'
         WHEN u.status IN ('active','banned') AND u.deleted_at IS NULL THEN 'enrolled'
         ELSE 'unresolved' END AS disposition
    FROM latest a LEFT JOIN users u ON a.user_id=u.id
)
SELECT json_build_object(
 'neverInstalled',(SELECT count(*) FROM users u WHERE u.deleted_at IS NULL
    AND u.status IN ('active','banned') AND NOT EXISTS
    (SELECT 1 FROM latest l WHERE l.user_id=u.id)),
 'name',current_database(), 'server',current_setting('server_version_num'),
 'bytes',pg_database_size(current_database()), 'wal',current_setting('wal_level'),
 'otherDatabases',(SELECT count(*) FROM pg_database WHERE NOT datistemplate
    AND datname NOT IN ('postgres',current_database())),
 'identityGaps',(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema'
    AND c.relkind='r' AND (c.relreplident='n' OR (c.relreplident='d' AND NOT EXISTS
    (SELECT FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary)))),
 'owners',coalesce((SELECT json_agg(owners) FROM owners),'[]'::json));
COMMIT;
"""


def run(*argv):
    return subprocess.check_output(argv, timeout=30, encoding="utf-8", stderr=subprocess.DEVNULL,
                                   env={"PATH": "/usr/bin:/usr/sbin:/bin", "LC_ALL": "C"})


def docker(*args):
    return run("docker", "--host", "unix:///var/run/docker.sock", *args)


def database():
    record = json.loads(run("runuser", "-u", "postgres", "--", "psql", "-XqAt",
                            "-h", "/var/run/postgresql", "-p", "5432", "-v", "ON_ERROR_STOP=1",
                            "-d", "openclaude_v5_selfhost", "-c", SQL))
    if record["name"] != "openclaude_v5_selfhost":
        raise ValueError("database mismatch")
    return record


def read_volumes():
    names = [v for v in docker("volume", "ls", "--format", "{{.Name}}").splitlines()
             if v.startswith("oc-v5-")]
    records = []
    for i in range(0, len(names), 50):
        batch = names[i:i+50]
        data = json.loads(docker("volume", "inspect", *batch))
        if sorted(v["Name"] for v in data) != sorted(batch):
            raise ValueError("inspect mismatch")
        records.extend(data)
    return records


def when(value):
    stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("naive timestamp")
    return stamp.timestamp()


def volumes(owners, items):
    excluded = {o["uid"] for o in owners if o.get("disposition") == "deleted"}
    unresolved = {o["uid"] for o in owners if o.get("disposition") not in ("deleted", "enrolled")}
    enrolled = [o for o in owners if o.get("disposition") == "enrolled"]
    expected = {o["uid"]: o for o in enrolled if o["installed"]}
    found, issues = set(), collections.Counter()
    hosts = {o["host_uuid"] for o in enrolled}
    if unresolved:
        issues["unresolved_account"] = len(unresolved)
    if not owners or not expected:
        issues["no_installed_history"] += 1
    if len(hosts) != 1 or not all(hosts):
        issues["ambiguous_hosts"] += 1
    if len(enrolled) > len(expected):
        issues["unfinished_install"] = len(enrolled) - len(expected)
    metadata = []
    for v in items:
        match = VOLUME.fullmatch(v["Name"])
        if not match or match[1] not in ROLES:
            issues["unclassified"] += 1
            continue
        role, uid = match.groups()
        if uid not in expected:
            issues["retained_after_deletion" if uid in excluded else "orphan"] += 1
            continue
        if (uid, role) in found:
            issues["duplicate"] += 1
        found.add((uid, role))
        labels = v.get("Labels") or {}
        if (v["Scope"] != "local" or v["Driver"] != "local" or v.get("Options")
                or labels.get("com.openclaude.v3.managed") != "1"
                or labels.get("com.openclaude.v3.uid") != uid
                or labels.get("com.openclaude.runtime_channel") != "v5"):
            issues["ownership_mismatch"] += 1
        if when(v["CreatedAt"]) > expected[uid]["observed"]:
            issues["newer_than_install"] += 1
        metadata.append((uid, role, v["CreatedAt"], expected[uid]["host_uuid"]))
    missing = len(expected) * len(ROLES) - len(found)
    if missing:
        issues["missing"] += missing
    digest = hashlib.sha256(json.dumps(sorted(metadata)).encode()).hexdigest()
    return {"installedUsers": len(expected), "excludedDeleted": len(excluded),
            "noActiveContainer": sum(o.get("state") == "vanished" for o in expected.values()),
            "expected": len(expected)*len(ROLES),
            "observed": len(items), "issues": dict(issues), "metadataDigest": digest}


def backup(status, now):
    result = {}
    for tier, hours in (("core", 36), ("coreOffsite", 36), ("full", 8*24)):
        data = status.get(tier) or {}
        stamp = data.get("lastOkAt")
        age = (now-when(stamp))/3600 if stamp else None
        fresh = age is not None and 0 <= age <= hours
        code = data.get("result")
        result[tier] = {"latest": code, "lastOkAt": stamp, "fresh": fresh,
                        "pass": fresh and code == "ok" and data.get("at") == stamp,
                        "ciphertextReceipt": bool(re.fullmatch("[0-9a-f]{64}",
                                                  data.get("lastOkReceiptSha256", "")))}
    return result


def collect_inventory():
    if socket.gethostname() != "v3-dev-sg":
        raise ValueError("unsupported source")
    live = Path("/opt/openclaude/openclaude-v5-selfhost-live")
    release = live.resolve(strict=True)
    before = database()
    report = volumes(before.pop("owners"), read_volumes())
    after = database()
    if release != live.resolve(strict=True) or report != volumes(after["owners"], read_volumes()):
        raise ValueError("source changed; replan")
    path = Path("/var/lib/openclaude-v5-selfhost/pg-backup-status.json")
    now = dt.datetime.now(dt.timezone.utc)
    tiers = backup(json.loads(path.read_text()), now.timestamp())
    blockers = [k + "_backup" for k, v in tiers.items() if not v["pass"]]
    if report["issues"]:
        blockers.append("user_volumes")
    fast = []
    if before["wal"] != "logical":
        fast.append("wal_level")
    if before["identityGaps"]:
        fast.append("replica_identity")
    host = Path("/root/.openclaude-v5-selfhost")
    db_names = sorted(p.name for p in host.iterdir() if p.suffix in (".db", ".sqlite", ".sqlite3"))
    fs = os.statvfs("/var/lib/docker")
    shared = run("systemctl", "show", "openclaude-v5-pg-r2-backup.timer",
                 "--property=LoadState,ActiveState").splitlines()
    return {"schema": 1, "scope": "selfhost-source-metadata", "capturedAt": now.isoformat(),
            "release": release.name, "arch": platform.machine(), "database": before,
            "source": identity(),
            "freeGiB": round(fs.f_bavail*fs.f_frsize/GIB, 1), "volumes": report,
            "localSqliteCandidates": len(db_names), "backup": tiers,
            "commercialBackupTimerActive": "ActiveState=active" in shared,
            "sourceIssues": blockers, "fastPathIssues": fast, "canCutover": False,
            "outstanding": ["content_and_external_dependency_inventory", "target_identity",
                            "joint_restore_proof", "single_writer_fence", "authorization"]}


if __name__ == "__main__":
    try:
        if sys.argv[1:] != ["--selfhost"]:
            raise ValueError("unsupported arguments")
        inventory = collect_inventory()
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "inspectionFailed": type(exc).__name__}))
        sys.exit(1)
    print(json.dumps(inventory, indent=2))
    sys.exit(3 if inventory["sourceIssues"] else 0)
