#!/usr/bin/env python3
"""One trusted management node, one durable instance registry. Never an activation token."""
import argparse
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess as sp
import sys
import time

from handoff_policy import DOMAIN, ROLES, attestation, initial, required, sha, transition
from machine_identity import identity
from admission_proof import admitted_restore
import startup_guard
from proofs import signed
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata

ZERO = "0" * 64
TTL = 300


def binding(root, config):
    private_dir(root)
    st = root.stat()
    controller = identity()
    check(controller not in (config["first"], config["second"]), "independent controller required")
    return {"domain": DOMAIN + "/enroll", "controller": controller, "directory": str(root),
            "device": st.st_dev, "inode": st.st_ino, "configuration": config}


def enrollment(root, config):
    initial(config)
    doc = binding(root, config)
    check(not any(root.iterdir()), "nonempty registry")
    return doc


def enroll(root, keys, config, signature):
    doc = enrollment(root, config)
    signed(canonical(doc), signature, keys / "authority.pub", config["pins"]["authority"])
    # Explicit, once-only enrollment. A missing journal is never auto-created
    # on a read or a write. The operator must independently pin this config.
    path = root / "registry.db"
    with path.open("xb") as f:
        os.fchmod(f.fileno(), 0o600)
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, isolation_level=None)
    try:
        db.executescript("""PRAGMA synchronous=FULL;
          BEGIN IMMEDIATE;
          CREATE TABLE enrollment(body BLOB NOT NULL,signature BLOB NOT NULL);
          CREATE TABLE events(seq INTEGER PRIMARY KEY, body BLOB NOT NULL, hash TEXT UNIQUE NOT NULL);
          CREATE TABLE jobs(id TEXT PRIMARY KEY);
          CREATE TABLE rejected(at INTEGER NOT NULL,reason TEXT NOT NULL);
          CREATE TRIGGER no_edit BEFORE UPDATE ON events BEGIN SELECT raise(ABORT,'immutable'); END;
          CREATE TRIGGER no_remove BEFORE DELETE ON events BEGIN SELECT raise(ABORT,'immutable'); END;""")
        db.execute("INSERT INTO enrollment VALUES(?,?)", (canonical(doc), signature))
        db.execute("COMMIT")
    finally:
        db.close()
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Journal:
    def __init__(self, db, config, keys, registry, audit=False):
        self.registry = registry
        self.db, self.config, self.keys = db, config, keys
        self.state = initial(config)
        self.pending = None
        self.seq, self.head, self.last_time = 0, ZERO, 0
        self.completed, self.intents = {}, {}
        self.fence = None
        self.activation, self.admitted, self.boots = None, None, set()
        self.pg_receipt = None
        for seq, raw, head in db.execute("SELECT seq,body,hash FROM events ORDER BY seq"):
            event = json.loads(raw)
            check(seq == self.seq + 1 and event["previous"] == self.head and
                  head == digest(raw) and canonical(event) == raw, "registry chain invalid")
            self.apply(event, head, audit)
        check(self.last_time <= int(time.time()), "management clock regressed")

    def apply(self, event, head, audit):
        at, item = event["at"], event["item"]
        check(type(at) is int and at >= self.last_time, "invalid event clock")
        if event["kind"] == "startup":
            startup_guard.validate(self, item, at, audit)
            self.boots.add(item["challenge"]["boot"])
        elif event["kind"] == "intent":
            expected = self.make(item["action"], item["request"], item["data"], at, item["nonce"])
            if item["action"] == "verify" and "admissionVersion" not in item:
                # Old journals remain auditable but cannot authorize a new
                # commit or a boot without the PG-bound endorsement.
                expected.pop("admissionVersion")
            check(expected == item and item["request"] not in self.intents, "invalid intent history")
            self.pending = item
            self.intents[item["request"]] = item
        else:
            check(event["kind"] == "finish" and self.pending is not None and
                  self.pending["request"] == item["request"] and at < self.pending["expires"],
                  "receipt order")
            if audit:
                self.verify(item["proofs"])
            action = self.pending["action"]
            self.state = transition(self.config, self.state, action, self.pending["data"], at)
            if action in ("fence", "abort"):
                self.activation, self.admitted, self.pg_receipt = None, None, None
            if action == "fence":
                self.fence = head
            if action == "verify":
                target = self.state["plan"]["target"]
                role = "first" if self.config["first"] == target else "second"
                self.admitted = (item["proofs"][role]["evidenceSha256"]
                                 if self.pending.get("admissionVersion") == 1 else None)
                packet = item.get("targetEvidence")
                if packet is not None:
                    check(packet["domain"] == "oc-v5-admitted-restore/v1"
                          and digest(canonical(packet)) == self.admitted
                          and packet["receipt"]["epoch"] == self.state["epoch"]
                          and sha(packet["receipt"]["receiptSha256"]), "wrong admission proof")
                    self.pg_receipt = packet["receipt"]["receiptSha256"]
            if action == "commit" and sha(self.admitted):
                self.activation = {"target": self.state["writer"], "epoch": self.state["epoch"],
                                   "job": self.state["plan"]["job"], "grant": head,
                                   "admission": self.admitted}
                if self.pg_receipt:
                    self.activation["receipt"] = self.pg_receipt
            if self.state["phase"] == "ready":
                self.fence = None
            self.completed[item["request"]] = {"event": head, "epoch": self.state["epoch"],
                                               "phase": self.state["phase"], "action": action}
            self.pending = None
        self.seq, self.head, self.last_time = self.seq + 1, head, at

    def append(self, kind, item, now):
        event = {"previous": self.head, "at": now, "kind": kind, "item": item}
        raw = canonical(event)
        head = digest(raw)
        self.db.execute("INSERT INTO events VALUES(?,?,?)", (self.seq + 1, raw, head))
        self.apply(event, head, False)

    def status(self):
        s = self.state
        return {"instance": self.config["instance"], "edition": self.config["edition"],
                "revision": self.seq, "head": self.head, "registeredWriter": s["writer"],
                "epoch": s["epoch"], "phase": s["phase"], "pending": self.pending,
                "planSha256": digest(canonical(s["plan"])) if s["plan"] else None,
                "seal": s["seal"], "fenceSha256": self.fence,
                "canCutover": False}

    def make(self, action, request, data, now, nonce):
        check(sha(request) and sha(nonce), "invalid request id")
        if self.state["phase"] == "seeded":
            # An ARM may have actually taken the locks and closed the guards,
            # even when the controller never received its reply.
            uncertain = self.pending and self.pending["action"] in ("arm", "abort")
            check(not (action == "cancel" and uncertain) and not (action == "abort" and not uncertain),
                  "uncertain arm needs guarded abort")
        next_state = transition(self.config, self.state, action, data, now)
        if action == "seal":
            check(data["fenceSha256"] == self.fence, "wrong fence generation")
        plan = self.state["plan"] or next_state["plan"]
        if action == "discard":
            check(self.pending and self.pending["action"] in ("plan", "discard"),
                  "no provisional plan")
            plan = self.pending["data"] if self.pending["action"] == "plan" else None
        expires = now + TTL
        if action not in ("discard", "abort", "cancel", "observe"):
            expires = min(expires, plan["windowEnd"])
        version = {"admissionVersion": 1} if action == "verify" else {}
        return {**version, "domain": DOMAIN + "/intent", "request": request, "nonce": nonce,
                "registrySha256": self.registry, "previous": self.head,
                "instance": self.config["instance"], "edition": self.config["edition"],
                "epoch": self.state["epoch"], "nextEpoch": next_state["epoch"],
                "nextWriter": next_state["writer"], "phase": self.state["phase"],
                "planSha256": digest(canonical(plan)) if plan else self.pending["planSha256"],
                "job": plan["job"] if plan else self.pending["job"],
                "seal": self.state["seal"], "expires": expires, "data": data,
                "action": action, "claims": required(self.config, self.state, action)}

    def begin(self, action, request, previous, data):
        if request in self.intents:
            intent = self.intents[request]
            check(intent["action"] == action and intent["previous"] == previous
                  and canonical(intent["data"]) == canonical(data), "request id collision")
            check(self.pending == intent or request in self.completed, "superseded intent")
            return self.completed.get(request, intent)
        check(previous == self.head, "stale head")
        now = int(time.time())
        if self.pending:
            # Supersession may only refresh an identical readback challenge,
            # or seek an independently attested safe return. No stale commit
            # can succeed once this CAS advances the journal.
            check(action in ("abort", "cancel", "discard") or (
                  now >= self.pending["expires"] and self.pending["action"] == action
                  and self.pending["data"] == data), "outstanding intent")
        intent = self.make(action, request, data, now, secrets.token_hex(32))
        if action == "plan" and not self.pending:
            check(not self.db.execute("SELECT 1 FROM jobs WHERE id=?", (data["job"],)).fetchone(),
                  "job already used")
            self.db.execute("INSERT INTO jobs VALUES(?)", (data["job"],))
        self.append("intent", intent, now)
        return intent

    def verify(self, proofs):
        check(set(proofs) == set(self.pending["claims"]), "incomplete witness set")
        for role, proof in proofs.items():
            check(role in ROLES and set(proof) == {"evidenceSha256", "signature"}, "invalid witness")
            body = canonical(attestation(self.pending, role, proof["evidenceSha256"]))
            signed(body, base64.b64decode(proof["signature"], validate=True),
                   self.keys / (role + ".pub"), self.config["pins"][role])

    def finish(self, request, proofs, restore=None):
        # A lost response can only replay a historical receipt, not a grant.
        if request in self.completed:
            return self.completed[request]
        check(self.pending and self.pending["request"] == request, "no matching intent")
        item = {"request": request, "proofs": proofs}
        if self.pending["action"] == "commit":
            check(sha(self.admitted) and sha(self.pg_receipt), "missing current target admission")
        if self.pending["action"] == "verify":
            check(self.pending.get("admissionVersion") == 1, "new verify challenge required")
            check(restore is not None, "missing recovery evidence")
            role = "first" if self.config["first"] == self.state["plan"]["target"] else "second"
            packet = admitted_restore(restore, self.keys / "authority.pub", self.config,
                                      self.state["plan"], self.state["seal"], self.pending, packet=True)
            item["targetEvidence"] = packet
            check(proofs.get(role, {}).get("evidenceSha256") == digest(canonical(packet)),
                  "target did not attest this restore")
        if self.pending["action"] in ("commit", "abort"):
            # Revalidate the entire endorsement chain before changing owners.
            Journal(self.db, self.config, self.keys, self.registry, audit=True)
        self.verify(proofs)
        now = int(time.time())
        check(now < self.pending["expires"], "fresh readback required")
        self.append("finish", item, now)
        return self.completed[request]


@contextmanager
def locked(root, keys, config, audit=False):
    doc = binding(root, config)
    path = root / "registry.db"
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
          and st.st_mode & 0o077 == 0, "unsafe registry")
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=10, isolation_level=None)
    try:
        db.executescript("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;")
        rows = db.execute("SELECT body,signature FROM enrollment").fetchall()
        check(len(rows) == 1 and rows[0][0] == canonical(doc), "registry binding changed")
        signed(rows[0][0], rows[0][1], keys / "authority.pub", config["pins"]["authority"])
        journal = Journal(db, config, keys, digest(canonical(doc)), audit)
        db.execute("SAVEPOINT op")
        try:
            yield journal
        except (ValueError, KeyError, TypeError, OSError, sp.SubprocessError) as exc:
            db.execute("ROLLBACK TO op")
            reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
            db.execute("INSERT INTO rejected VALUES(?,?)", (int(time.time()), reason))
            db.execute("COMMIT")
            raise
        db.execute("COMMIT")
    finally:
        db.close()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "keys", "config"):
        p.add_argument("--" + name, type=Path, required=True)
    subs = p.add_subparsers(dest="command", required=True)
    for name in ("propose", "status", "audit"):
        subs.add_parser(name)
    subs.add_parser("enroll").add_argument("--signature", type=Path, required=True)
    begin = subs.add_parser("begin")
    for name in ("action", "request", "previous"):
        begin.add_argument("--" + name, required=True)
    begin.add_argument("--data", type=Path)
    finish = subs.add_parser("finish")
    finish.add_argument("--request", required=True)
    finish.add_argument("--proofs", type=Path, required=True)
    finish.add_argument("--restore", type=Path)
    challenge = subs.add_parser("startup-challenge")
    challenge.add_argument("--node", required=True)
    challenge.add_argument("--epoch", required=True, type=int)
    challenge.add_argument("--boot", required=True)
    guard = subs.add_parser("startup-check")
    guard.add_argument("--master-proof", action="store_true")
    guard.add_argument("--challenge", type=Path, required=True)
    guard.add_argument("--proofs", type=Path, required=True)
    args = p.parse_args()
    cfg = json.loads(read_metadata(args.config))
    root, keys = args.root, args.keys
    if args.command == "propose":
        return enrollment(root, cfg)
    if args.command == "enroll":
        enroll(root, keys, cfg, read_metadata(args.signature))
    with locked(root, keys, cfg, args.command in ("audit", "startup-check", "startup-challenge")) as journal:
        if args.command == "startup-challenge":
            return startup_guard.challenge(journal, args.node, args.epoch, args.boot)
        if args.command == "startup-check":
            request = json.loads(read_metadata(args.challenge))
            decision = startup_guard.consume(journal, request, json.loads(read_metadata(args.proofs)))
            if args.master_proof:
                return startup_guard.master_proof(journal, request, decision)
            return decision
        if args.command == "begin":
            data = json.loads(read_metadata(args.data)) if args.data else {}
            return journal.begin(args.action, args.request, args.previous, data)
        if args.command == "finish":
            return journal.finish(args.request, json.loads(read_metadata(args.proofs)), args.restore)
        return journal.status()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.stdout.buffer.write(canonical(main()))
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sp.SubprocessError, sqlite3.DatabaseError) as exc:
        reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
        print(json.dumps({"canCutover": False, "rejected": reason}))
        sys.exit(1)
