"""Read-only historical ancestry replay. Never produces live/acceptance receipts."""
import argparse
import json
import sqlite3
from collections import Counter
from datetime import datetime
from pathlib import Path

from lib.v5_lease_evidence import FAILED, RESOURCE, SHA, classify


def timestamp(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")


def replay(db, repo, start, end):
    if timestamp(start) >= timestamp(end):
        raise ValueError("empty time range")
    with db:
        db.execute("BEGIN")
        failures = dict(db.execute("SELECT id,updated_at FROM lease WHERE status='failed' "
                                   "AND created_at>=? AND updated_at<? AND resource=?",
                                   (start, end, RESOURCE)))
        pending = {r[0]: r for r in db.execute(FAILED + " AND created_at>=? AND updated_at<?",
                                               (start, end)) if SHA.fullmatch(r[1])}
        trains = db.execute(
            """SELECT seq,target_sha,finished_at FROM train WHERE resource=?
               AND status='committed' AND finished_at>=? AND finished_at<?
               ORDER BY finished_at,seq""", (RESOURCE, start, end)).fetchall()
    sample = len(pending)
    first = Counter()
    for seq, head, finished in trains:
        candidates = [r for key, r in pending.items() if failures[key] < finished]
        if not candidates:
            continue
        if not SHA.fullmatch(head):
            raise ValueError("invalid target")
        for key, _, code in classify(repo, head, candidates):
            if code == "contained":
                first[seq] += 1
                del pending[key]
    return {"schema": 1, "mode": "historical_ancestry_only", "from": start, "until": end,
            "failedShaRides": sample, "firstContainingTrain": dict(first),
            "unproved": len(pending), "acceptance": "unverified"}


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--db", type=Path, required=True)
    args.add_argument("--repo", type=Path, required=True)
    args.add_argument("--since", required=True)
    args.add_argument("--until", required=True)
    options = args.parse_args()
    ledger = sqlite3.connect(options.db.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    ledger.execute("PRAGMA query_only=ON")
    print(json.dumps(replay(ledger, options.repo, options.since, options.until)))
