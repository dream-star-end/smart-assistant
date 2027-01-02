"""Selfhost R0/R1: read-through event identity + append-only Git coverage.

A historical failure never becomes a settlement. Nothing in this module can
publish a callback, claim an action, or modify a legacy ticket/train/lease.
"""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

RESOURCE = "deploy:selfhost"
SHA = re.compile(r"[0-9a-f]{40}")
LIB = Path(__file__).resolve().parents[1] / "v5-lease-lib.sh"

# Project the original transactional event rather than dual-writing it.
# Never export actor, callback address, detail, environment or message body.
SCHEMA = """
BEGIN IMMEDIATE;
CREATE VIEW IF NOT EXISTS release_phase_v1 AS
 SELECT 'dogfood/event/' || seq AS event_id, 1 AS schema_version,
        seq AS revision, subject_id AS operation_id, event AS phase, created_at
 FROM event;
CREATE TABLE IF NOT EXISTS release_proof_v1 (
 version INTEGER PRIMARY KEY, generation INTEGER NOT NULL, slot TEXT NOT NULL,
 train_id TEXT NOT NULL, sha TEXT NOT NULL, artifact TEXT NOT NULL,
 observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS release_coverage_v1 (
 lease_id TEXT NOT NULL, version INTEGER NOT NULL REFERENCES release_proof_v1(version),
 want TEXT NOT NULL, code TEXT NOT NULL CHECK(code IN ('contained','absent','unknown','policy_required')),
 PRIMARY KEY (lease_id,version)
);
COMMIT;
"""
# Only immutable terminal SHA rides. Strict policies must NOT inherit a sibling's
# inclusion receipt. Invalid policy documents are never treated as legacy.
RIDES = """
SELECT id,want_sha,
 CASE WHEN result_json IS NULL THEN 0
      WHEN NOT json_valid(result_json) THEN 1
      WHEN json_type(result_json)!='object' THEN 1
      WHEN json_type(result_json,'$.releasePolicyBinding') IS NOT NULL THEN 1
      WHEN json_type(result_json,'$.request.releasePolicy') IS NOT NULL THEN 1
      WHEN json_type(result_json,'$.request') IS NOT NULL
       AND json_type(result_json,'$.request')!='object' THEN 1
      ELSE 0 END
 FROM lease WHERE resource='deploy:selfhost' AND mode='ride' AND length(want_sha)=40
"""
FAILED = RIDES + " AND status='failed'"
SUBSCRIBED = RIDES + """ AND status='satisfied'
 AND EXISTS(SELECT 1 FROM release_subscription_v1 s WHERE s.lease_id=lease.id
            AND s.uid=lease.owner_uid)"""


@dataclass(frozen=True)
class Proof:
    version: int  # monotone deploy_state.lock_version, including reverts
    generation: int
    slot: str
    train_id: str
    sha: str
    artifact: str


def run(*args, stdin=None):
    return subprocess.run(args, text=True, input=stdin, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=2, check=True).stdout.strip()


def read_proof(db, live, state, marker):
    if db.execute("SELECT 1 FROM train WHERE resource=? AND status NOT IN ('committed','failed')",
                  (RESOURCE,)).fetchone():
        return None
    if not live.is_symlink() or state.is_symlink() or marker.is_symlink():
        return None
    if not marker.is_file() or not state.is_file():
        return None
    phases = [s for s in state.read_text().splitlines() if s.startswith("phase=")]
    if phases != ["phase=committed"]:
        return None
    # Reuse all existing policy hold / exact acceptance checks.
    sha = run("bash", "-ec", 'source "$1"; lease_live_committed_sha', "_", str(LIB))
    path = live.resolve(strict=True)
    complete = path / ".complete"
    if complete.is_symlink() or not SHA.fullmatch(sha):
        return None
    meta = json.loads(complete.read_text())
    artifact = meta.get("artifactSha256")
    if meta.get("sourceCommit") != sha or not re.fullmatch("[0-9a-f]{64}", artifact or ""):
        return None
    train = db.execute(
        """SELECT id FROM train WHERE resource=? AND status='committed'
           AND target_sha=? AND rel_path=? AND finished_at IS NOT NULL ORDER BY seq DESC LIMIT 1""",
        (RESOURCE, sha, str(path))).fetchone()
    if not train:
        return None
    row = run("runuser", "-u", "postgres", "--", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
              "-d", "openclaude_v5_selfhost", "-c",
              "BEGIN READ ONLY; SET LOCAL statement_timeout='1s'; "
              "SELECT lock_version,generation,active_slot,active_release FROM deploy_state "
              "WHERE singleton AND phase='stable'; COMMIT;")
    if not row:
        return None
    version, generation, slot, active = row.split("|")
    if active != str(path) or slot not in ("A", "B"):
        return None
    pid = run("systemctl", "show", "-p", "MainPID", "--value",
              f"openclaude-v5-selfhost@{slot}.service")
    if not pid.isdigit() or pid == "0" or Path(f"/proc/{pid}/cwd").resolve(strict=True) != path:
        return None
    return Proof(int(version), int(generation), slot, train[0], sha, artifact)


def classify(repo, head, rides):
    """One Git walk for the entire batch. A missing object is not a negative."""
    git = ("git", "--no-replace-objects", "-C", str(repo))
    result = {}
    wanted = {sha for _, sha, policy in rides if not policy and SHA.fullmatch(sha)}
    if wanted:
        ancestors = set(run(*git, "rev-list", head).splitlines())
        missing = sorted(wanted - ancestors)
        result.update((sha, "contained") for sha in wanted & ancestors)
        if missing and run(*git, "rev-parse", "--is-shallow-repository") == "false":
            info = run(*git, "cat-file", "--batch-check=%(objectname) %(objecttype)",
                       stdin="\n".join(missing) + "\n")
            for line in info.splitlines():
                sha, kind = line.split()
                if kind == "commit":
                    result[sha] = "absent"
    return [(key, sha, "policy_required" if policy else result.get(sha, "unknown"))
            for key, sha, policy in rides]


def latest(db):
    row = db.execute("SELECT version,generation,slot,train_id,sha,artifact "
                     "FROM release_proof_v1 ORDER BY version DESC LIMIT 1").fetchone()
    return Proof(*row) if row else None


# The fallback names the only scope Git can speak for; it is not a feature receipt.
DEFAULT_SCOPE = ("登记变更", "主服务")
PUBLIC_NAME = re.compile(r"[\w.-]{1,48}")
SOURCES = {"runtime": {"active", "unverified"}, "flag": {"disabled"},
           "reverse": {"reverted"}, "acceptance": {"passed", "failed"}}


def append_effect(db, proof, key, want, feature, scope, source, seq, code,
                  activation="unverified", acceptance="unverified"):
    cursor = db.execute("INSERT INTO release_notice_v1(lease_id,phase) VALUES(?,'feature')", (key,))
    db.execute("""INSERT INTO release_effect_v1(revision,lease_id,want,version,generation,
                  feature,scope,source,seq,code,activation,acceptance)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
               (cursor.lastrowid, key, want, proof.version, proof.generation, feature, scope,
                source, seq, code, activation, acceptance))


def project_effects(db, proof, key, want, code):
    # Only transitions are published. In particular an unchanged unknown state
    # must not generate a notice for every old subscription on every train.
    scopes = {(f, s): (v, prior, activation) for f, s, v, prior, activation in db.execute(
        """SELECT feature,scope,version,code,activation FROM release_effect_v1
           WHERE revision IN (SELECT max(revision) FROM release_effect_v1
             WHERE lease_id=? AND want=? GROUP BY feature,scope)""", (key, want))}
    scopes.setdefault(DEFAULT_SCOPE, (None, None, None))
    for (feature, scope), (version, prior, activation) in scopes.items():
        if version != proof.version and (prior != code or activation != "unverified"):
            append_effect(db, proof, key, want, feature, scope, "git", 0, code)


def observe(db, probe, event):
    """Trusted local ledger writer only. No callback, Git text or user payload is a receipt.

    Sequence numbers are contiguous per (lease, feature, scope, proof), across
    sources. Re-enabling requires a new positive runtime proof, not just flag-on.
    """
    key, want, feature, scope, seq, source, value = (
        event.get(k) for k in ("lease", "want", "feature", "scope", "seq", "source", "value"))
    if (not all(isinstance(x, str) and PUBLIC_NAME.fullmatch(x) for x in (feature, scope))
            or (feature, scope) == DEFAULT_SCOPE or type(seq) is not int or not 0 < seq < 2**53
            or value not in SOURCES.get(source, ())):
        raise ValueError("invalid scoped receipt")
    proof = probe()
    if (not proof or type(event.get("version")) is not int or type(event.get("generation")) is not int
            or (event["version"], event["generation"]) != (proof.version, proof.generation)):
        raise ValueError("stale receipt")
    with db:
        db.execute("BEGIN IMMEDIATE")
        check_current(db, proof)
        ride = db.execute(SUBSCRIBED + " AND id=? AND want_sha=?", (key, want)).fetchone()
        if not ride or ride[2]:
            raise ValueError("not a subscribed ordinary success")
        coverage = db.execute("""SELECT code FROM release_effect_v1 WHERE lease_id=? AND want=?
            AND feature=? AND scope=? ORDER BY revision DESC LIMIT 1""", (key, want, *DEFAULT_SCOPE)).fetchone()
        if not coverage or coverage[0] != "contained":
            raise ValueError("no current inclusion proof")
        previous = db.execute("""SELECT seq,source,activation,acceptance FROM release_effect_v1
            WHERE lease_id=? AND want=? AND feature=? AND scope=? AND version=?
            ORDER BY seq DESC LIMIT 1""", (key, want, feature, scope, proof.version)).fetchone()
        last, origin, active, accepted = previous or (0, None, "unverified", "unverified")
        if seq == last and source == origin and value == (accepted if source == "acceptance" else active):
            return
        if seq != last + 1 or (source == "acceptance" and active != "active"):
            raise ValueError("stale, conflicting or ungrounded receipt")
        if source == "acceptance":
            accepted = value
        else:
            active, accepted = value, "unverified"
        append_effect(db, proof, key, want, feature, scope, source, seq, coverage[0], active, accepted)


def check_current(db, prior):
    if latest(db) != prior or db.execute(
            "SELECT 1 FROM train WHERE resource=? AND status NOT IN ('committed','failed')",
            (RESOURCE,)).fetchone():
        raise ValueError("concurrent release")


def refresh(db, repo, probe):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='release_coverage_v1'").fetchone():
        db.executescript(SCHEMA)
    proof = probe()
    if not proof:
        return
    prior = latest(db)
    if prior and (proof.version < prior.version or
                  (proof.version == prior.version and proof != prior)):
        raise ValueError("stale or conflicting proof")
    rides = db.execute(FAILED).fetchall()
    history = {key: (sha, code) for key, sha, code in db.execute(
        """SELECT l.id,c.want,c.code FROM lease l JOIN release_coverage_v1 c
           ON c.lease_id=l.id AND c.version=(SELECT max(version)
               FROM release_coverage_v1 WHERE lease_id=l.id)
           WHERE l.resource=? AND l.status='failed'""", (RESOURCE,))}
    # Sparse history: only material transitions. A fresh proof also covers all
    # unchanged rows. For an unchanged version only new terminal rides need work.
    pending = SUBSCRIBED
    if prior == proof:
        rides = [row for row in rides if row[0] not in history]
        pending += """ AND NOT EXISTS(SELECT 1 FROM release_effect_v1 e
                         WHERE e.lease_id=lease.id AND e.want=lease.want_sha)"""
    subscriptions = db.execute(pending + " ORDER BY seq").fetchall()
    if prior == proof and not rides and not subscriptions:
        return
    classified = classify(repo, proof.sha, rides + subscriptions)
    changes = [(key, proof.version, sha, code) for key, sha, code in classified[:len(rides)]
               if history.get(key) != (sha, code)]
    if probe() != proof:
        raise ValueError("proof changed")
    # Never hold SQLite's writer lock across Git, PG or a process probe.
    with db:
        db.execute("BEGIN IMMEDIATE")
        check_current(db, prior)
        if prior != proof:
            db.execute("INSERT INTO release_proof_v1(version,generation,slot,train_id,sha,artifact)"
                       " VALUES(?,?,?,?,?,?)", tuple(asdict(proof).values()))
        db.executemany("INSERT INTO release_coverage_v1(lease_id,version,want,code)"
                       " VALUES(?,?,?,?)", changes)
        for key, want, code in classified[len(rides):]:
            project_effects(db, proof, key, want, code)


def report(db, key, uid, probe):
    ride = db.execute(FAILED + " AND id=? AND owner_uid=?", (key, uid)).fetchone()
    if not ride:
        raise ValueError("no such failed ride")
    output = {"schema": 1, "leaseId": key, "attempt": "failed", "code": "unknown",
              "activation": "unverified", "acceptance": "unverified", "history": []}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='release_coverage_v1'").fetchone():
        return output
    proof = latest(db)
    output["history"] = [
        dict(version=v, trainId=t, sourceCommit=sha, code=code, observedAt=at)
        for v, t, sha, code, at in db.execute(
            """SELECT version,train_id,sha,code,observed_at FROM release_coverage_v1
               JOIN release_proof_v1 USING(version) WHERE lease_id=? AND want=?
               ORDER BY version DESC LIMIT 20""", (key, ride[1]))]
    try:
        current = probe() if proof and output["history"] else None
    except (OSError, ValueError, AttributeError, TypeError, subprocess.SubprocessError):
        return output  # PG/systemd/manifest not available; history is NOT current.
    if proof and proof == current and proof == latest(db):
        output["code"] = "policy_required" if ride[2] else output["history"][0]["code"]
        output["proof"] = asdict(proof)
    return output


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("refresh", "coverage", "observe"))
    parser.add_argument("--id")
    args = parser.parse_args()
    write = args.action != "coverage"
    uri = Path(os.environ["OC_V5_LEASE_DB"]).as_uri() + ("?mode=rw" if write else "?mode=ro")
    db = sqlite3.connect(uri, uri=True, timeout=0.25)
    db.execute("PRAGMA foreign_keys=ON")

    def probe():
        return read_proof(db, Path(os.environ["OC_V5_LEASE_LIVE_LINK"]),
                          Path(os.environ["OC_V5_LEASE_SURVIVOR_STATE"]),
                          Path(os.environ["OC_V5_LEASE_SURVIVOR_COMMITTED"]))

    if args.action == "observe":
        observe(db, probe, json.load(sys.stdin))
    elif write:
        refresh(db, Path(os.environ["OC_V5_LEASE_REPO_ROOT"]), probe)
    else:
        uid = os.environ.get("OC_USER_ID", "")
        if not uid.isdigit() or not args.id:
            parser.error("coverage requires OC_USER_ID and --id")
        print(json.dumps(report(db, args.id, uid, probe)))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, AttributeError, TypeError, sqlite3.Error,
            subprocess.SubprocessError) as exc:
        sys.exit(f"release evidence unavailable ({type(exc).__name__})")
