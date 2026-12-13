#!/usr/bin/env python3
"""Selfhost recovery arbiter. Only the existing worker schedules work.

A term authorizes *one* entry to the watch program. An unused grant can expire;
a consumed grant cannot be stolen, even if its holder or result disappears.
All state transitions and associated event-stream facts commit together.
"""
from contextlib import contextmanager
from pathlib import Path
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import time


RESOURCE = "deploy:selfhost"
SCHEMA = """
CREATE TABLE IF NOT EXISTS release_incident_v1(
 generation INTEGER PRIMARY KEY AUTOINCREMENT,
 resource TEXT NOT NULL, fingerprint TEXT NOT NULL, opened INTEGER NOT NULL,
 closed INTEGER, ticket TEXT, requested INTEGER NOT NULL DEFAULT 0
);
-- A train hold, the manual marker and a disarmed watch can be three signals
-- of the same physical recovery. There is just one recovery lane per host.
CREATE UNIQUE INDEX IF NOT EXISTS release_recovery_open_v1
 ON release_incident_v1(resource) WHERE closed IS NULL;
CREATE TABLE IF NOT EXISTS release_member_v1(
 generation INTEGER NOT NULL REFERENCES release_incident_v1(generation),
 kind TEXT NOT NULL, subject TEXT NOT NULL, PRIMARY KEY(generation,kind,subject)
);
CREATE TABLE IF NOT EXISTS release_action_v1(
 term INTEGER PRIMARY KEY AUTOINCREMENT,
 generation INTEGER NOT NULL REFERENCES release_incident_v1(generation),
 token TEXT NOT NULL UNIQUE, mode TEXT NOT NULL CHECK(mode IN ('restore','probe-only')),
 train TEXT NOT NULL, attempt INTEGER NOT NULL, launch INTEGER NOT NULL,
 expires INTEGER NOT NULL, state TEXT NOT NULL
 CHECK(state IN ('reserved','running','reported','consumed','expired')),
 rc INTEGER, detail TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS release_one_action_v1
 ON release_action_v1(generation) WHERE state IN ('reserved','running','reported');
CREATE INDEX IF NOT EXISTS release_action_revision_v1 ON release_action_v1(generation,term);
"""


def connect(path):
    db = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=rw", uri=True,
                         timeout=4, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


@contextmanager
def write(db):
    with db:
        db.execute("BEGIN IMMEDIATE")
        yield


def record(db, gen, event, detail):
    db.execute("""INSERT INTO event(subject_id,event,actor,detail,created_at)
               VALUES(?,?,'autorecover',?,strftime('%Y-%m-%dT%H:%M:%SZ','now'))""",
               (f"recovery-{gen}", event, str(detail)))


def train(db):
    row = db.execute("""SELECT id FROM train WHERE resource=?
                     AND status='recovery_required'""", (RESOURCE,)).fetchone()
    return row[0] if row else ""


def current(db, gen):
    row = db.execute("""SELECT * FROM release_incident_v1 WHERE resource=?
                      AND generation=? AND closed IS NULL""", (RESOURCE, gen)).fetchone()
    if not row:
        raise ValueError("stale recovery generation")
    return row


def pending(db, gen):
    return db.execute("""SELECT * FROM release_action_v1 WHERE generation=?
                       AND state IN ('reserved','running','reported')""", (gen,)).fetchone()


def revision(db, gen):
    return db.execute("""SELECT coalesce(max(term),0) FROM release_action_v1
                       WHERE generation=?""", (gen,)).fetchone()[0]


def sync(db, signal, expected):
    """Worker-only observation. No CI checks or historic failed rides as input."""
    with write(db):
        row = db.execute("""SELECT * FROM release_incident_v1
                         WHERE resource=? AND closed IS NULL""", (RESOURCE,)).fetchone()
        if expected and (not row or int(expected) != row["generation"]):
            if db.execute("""SELECT 1 FROM release_incident_v1
                         WHERE resource=? AND generation=? AND closed IS NOT NULL""",
                         (RESOURCE, expected)).fetchone():
                # Committed close followed by a crash before filesystem archive.
                return {"generation": int(expected), "closed": True}
            raise ValueError("incident file/ledger disagree")
        tid = train(db)
        if not row:
            if not signal and not tid:
                return {}
            if tid:
                cause = "train-held"
            elif signal in ("manual-recovery", "watch-disarmed", "legacy"):
                cause = signal
            else:
                raise ValueError("no recovery evidence")
            fp = f"dogfood/{RESOURCE}/recovery/{cause}"
            gen = db.execute("""INSERT INTO release_incident_v1(resource,fingerprint,opened)
                              VALUES(?,?,?)""", (RESOURCE, fp, int(time.time()))).lastrowid
            record(db, gen, "recovery-opened", fp)
        else:
            gen = row["generation"]
        if tid:
            db.execute("INSERT OR IGNORE INTO release_member_v1 VALUES(?,'train',?)", (gen, tid))
        if signal or tid:
            db.execute("""INSERT OR IGNORE INTO release_member_v1
                       SELECT ?, 'ride', id FROM lease WHERE resource=? AND mode='ride'
                       AND status='registered'""", (gen, RESOURCE))
        a = pending(db, gen)
        if a and a["state"] == "reserved" and a["expires"] <= time.time():
            db.execute("UPDATE release_action_v1 SET state='expired' WHERE term=?", (a["term"],))
            record(db, gen, "recovery-grant-expired", a["term"])
            a = None
        return {"generation": gen, "revision": revision(db, gen),
                "action": dict(a) if a else None}


def reserve(db, gen, mode, attempt, launch, expected=0):
    with write(db):
        current(db, gen)
        if pending(db, gen):
            raise ValueError("outstanding action; reconcile first")
        if revision(db, gen) != int(expected):
            raise ValueError("stale recovery decision")
        token = secrets.token_hex(16)
        term = db.execute("""INSERT INTO release_action_v1
            (generation,token,mode,train,attempt,launch,expires,state)
            VALUES(?,?,?,?,?,?,?,'reserved')""",
            (gen, token, mode, train(db), int(attempt), int(launch), int(time.time()) + 90)).lastrowid
        record(db, gen, "recovery-reserved", term)
        return token


def enter(db, gen, token):
    with write(db):
        current(db, gen)
        a = pending(db, gen)
        now = int(time.time())
        if (not a or a["token"] != token or a["state"] != "reserved"
                or a["expires"] <= now or train(db) != a["train"]):
            raise ValueError("expired, consumed or superseded recovery grant")
        db.execute("UPDATE release_action_v1 SET state='running',expires=? WHERE term=?",
                   (now + 3600, a["term"]))
        record(db, gen, "recovery-started", a["term"])
        return a["mode"]


def finish(db, gen, token, rc, detail):
    with write(db):
        current(db, gen)
        a = pending(db, gen)
        if (not a or a["token"] != token or a["state"] != "running"
                or a["expires"] <= time.time()):
            raise ValueError("stale recovery result")
        db.execute("""UPDATE release_action_v1 SET state='reported',rc=?,detail=?
                    WHERE term=?""", (rc, detail, a["term"]))
        record(db, gen, "recovery-reported", f"term={a['term']} rc={rc}")


def execute(db, gen, token, watch, log, manual, disarm):
    # This is the transient unit, not the caller of systemd-run. Revalidate
    # after queueing. Never hold SQLite across the existing watch/deploy lock.
    mode = enter(db, gen, token)
    if not train(db) and not any(os.path.lexists(p) for p in (manual, disarm)):
        finish(db, gen, token, 75, "markers already cleared")
        return
    args = [watch, "--auto-recover"]
    if mode == "probe-only":
        args.append("--probe-only")
    with open(log, "w+b") as output:
        rc = subprocess.run(args, stdout=output, stderr=subprocess.STDOUT, check=False).returncode
        output.seek(max(0, output.tell() - 1024))
        lines = output.read().decode(errors="replace").splitlines()
    finish(db, gen, token, rc, (lines or [""])[-1][:180])


def consume(db, gen, token):
    with write(db):
        current(db, gen)
        a = pending(db, gen)
        if not a or a["token"] != token or a["state"] != "reported":
            raise ValueError("no matching receipt")
        db.execute("UPDATE release_action_v1 SET state='consumed' WHERE term=?", (a["term"],))
        record(db, gen, "recovery-consumed", a["term"])


def ticket(db, gen, receipt=""):
    # Persist intent BEFORE the non-idempotent board call. A lost reply must
    # go through a read-only lookup by the generation tag, never a second POST.
    with write(db):
        row = current(db, gen)
        if row["ticket"]:
            if receipt and receipt != row["ticket"]:
                raise ValueError("conflicting escalation receipts")
            return row["ticket"]
        if receipt:
            if not row["requested"]:
                raise ValueError("no outstanding escalation")
            if receipt == "not-started":
                db.execute("UPDATE release_incident_v1 SET requested=0 WHERE generation=?", (gen,))
                record(db, gen, "escalation-not-started", "")
            else:
                db.execute("UPDATE release_incident_v1 SET ticket=? WHERE generation=?", (receipt, gen))
                record(db, gen, "escalation-receipt", receipt)
            return receipt
        if row["requested"]:
            return "lookup"
        db.execute("UPDATE release_incident_v1 SET requested=1 WHERE generation=?", (gen,))
        record(db, gen, "escalation-requested", "")
        return "create"


def close(db, gen):
    with write(db):
        row = current(db, gen)
        if train(db) or pending(db, gen) or (row["requested"] and not row["ticket"]):
            raise ValueError("unresolved recovery")
        db.execute("UPDATE release_incident_v1 SET closed=? WHERE generation=?",
                   (int(time.time()), gen))
        record(db, gen, "recovery-closed", "")


def main(path, cmd, *args):
    db = connect(path)
    if cmd == "init":
        db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + "\nCOMMIT;")
    elif cmd == "sync":
        print(json.dumps(sync(db, *args)))
    else:
        fn = {"reserve": reserve, "run": execute, "consume": consume,
              "close": close, "ticket": ticket}[cmd]
        result = fn(db, *args)
        if result is not None:
            print(result)


if __name__ == "__main__":
    main(*sys.argv[1:])
