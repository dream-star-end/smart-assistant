"""Selfhost only: python3 -IB scripts/lib/v5_tape_storage_report.py [--candidate-cas-dir DIR].

Read pg_catalog, never tape rows. DIR is an explicit existing local CAS candidate,
not proof that it is configured. No object reads, writes, network or release credit.
For synthetic round-trip tests see scripts/rehearse-tape-cold.ts.
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import time

DB = "openclaude_v5_selfhost"
TAPE = "client_session_turn_tape_records"
TABLES = {TAPE, "client_session_live_frames", "client_session_turn_tape_model_records"}
FLOOR = 8 * 1024**3  # Report only. Canonical release gate remains authoritative.
SQL = """
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '500ms';
WITH r AS (
 SELECT c.relname AS name, pg_total_relation_size(c.oid) AS total,
        pg_indexes_size(c.oid) AS indexes,
        COALESCE(pg_total_relation_size(c.reltoastrelid),0) AS toast_incl_indexes,
        greatest(s.last_analyze,s.last_autoanalyze) AS analyzed_at,
        s.n_live_tup AS estimated_live, s.n_dead_tup AS estimated_dead
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   JOIN pg_stat_user_tables s ON s.relid=c.oid
  WHERE n.nspname='public' AND c.relkind='r'
    AND c.relname IN ('client_session_turn_tape_records','client_session_live_frames',
                      'client_session_turn_tape_model_records')
), enc AS MATERIALIZED (
 SELECT attname,most_common_vals,most_common_freqs FROM pg_stats
  WHERE schemaname='public' AND tablename='client_session_turn_tape_records'
    AND NOT inherited AND attname IN ('payload_encoding','visible_payload_encoding')
), freq AS (
 SELECT attname AS field,x.label AS codec,round((e.most_common_freqs[x.i]*100)::numeric,2) AS pct
 FROM enc e CROSS JOIN LATERAL unnest(e.most_common_vals::text::text[])
   WITH ORDINALITY AS x(label,i) WHERE x.label IN ('raw','gzip','cold_cas')
)
SELECT json_build_object('db',current_database(),'readonly',current_setting('transaction_read_only'),
 'relations',(SELECT json_agg(r ORDER BY name) FROM r),
 'sampled_common_encodings_row_pct_not_bytes',(SELECT json_agg(freq ORDER BY field,codec) FROM freq));
COMMIT;
"""


def catalog():
    # No user connection string, PG* overrides, password prompt or psqlrc.
    proc = subprocess.run(
        ["/usr/sbin/runuser", "-u", "postgres", "--", "/usr/bin/psql",
         "-XqAtw", "-v", "ON_ERROR_STOP=1", "-h", "/var/run/postgresql", "-d", DB],
        input=SQL, text=True, capture_output=True, check=True, timeout=10,
        env={"PATH": "/usr/bin:/bin", "PGOPTIONS": "-c default_transaction_read_only=on"})
    return json.loads(proc.stdout)


def split_sizes(doc):
    rows = doc["relations"]
    if (doc["db"] != DB or doc["readonly"] != "on" or len(rows) != len(TABLES)
            or {row["name"] for row in rows} != TABLES):
        raise ValueError("incomplete inventory")
    for row in rows:
        residual = row["total"] - row["indexes"] - row["toast_incl_indexes"]
        if residual < 0:
            raise ValueError("inconsistent catalog sizes")
        row["main_incl_aux"] = residual
    return {**doc, "relations_total_bytes": sum(row["total"] for row in rows)}


def capacity(total, available):
    return dict(total_bytes=total, available_bytes=available, release_floor_bytes=FLOOR,
                margin_bytes=available-FLOOR, extra_bytes_to_below_70pct=max(
                    0, total - available - (total * 7 - 1) // 10))


def candidate(root, max_entries=10000):
    # Inspect only the documented objects/ab/ab... layout. The CAS may be
    # multi-purpose: none of these bytes can be attributed to tapes by name.
    if not root.is_absolute() or not root.is_dir() or root.resolve(strict=True) != root:
        raise ValueError("not a private path")
    device = root.stat().st_dev
    prefix = root / "objects"
    info = dict(same_root_device=device == Path("/").stat().st_dev,
                observed_objects=0, observed_allocated_bytes=0, complete=False)
    deadline = time.monotonic() + 2
    if (prefix.is_symlink() or not prefix.is_dir() or prefix.stat().st_dev != device):
        return info
    remaining = max_entries
    with os.scandir(prefix) as dirs:
        for shard in dirs:
            remaining -= 1
            if (remaining < 0 or time.monotonic() > deadline
                    or not re.fullmatch("[0-9a-f]{2}", shard.name)
                    or not shard.is_dir(follow_symlinks=False)
                    or shard.stat(follow_symlinks=False).st_dev != device):
                return info
            with os.scandir(shard.path) as entries:
                for entry in entries:
                    remaining -= 1
                    if (remaining < 0 or time.monotonic() > deadline
                            or not re.fullmatch(shard.name + "[0-9a-f]{62}", entry.name)):
                        return info
                    s = entry.stat(follow_symlinks=False)
                    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_dev != device:
                        return info
                    info["observed_objects"] += 1
                    info["observed_allocated_bytes"] += s.st_blocks * 512
    info["complete"] = True
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate-cas-dir", type=Path)
    args = parser.parse_args()
    if socket.gethostname() != "v3-dev-sg" or os.geteuid() != 0:
        parser.error("personal host operator only")
    if args.candidate_cas_dir:
        allowed = Path("/var/lib/openclaude-v5-selfhost")
        if not args.candidate_cas_dir.resolve(strict=True).is_relative_to(allowed):
            parser.error("candidate must be inside the personal service storage root")
    report = split_sizes(catalog())
    if args.candidate_cas_dir:
        report["candidate_cas_all_objects_not_tape_only"] = candidate(args.candidate_cas_dir)
    fs = os.statvfs("/")
    report.update(utc=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  root=capacity(fs.f_blocks * fs.f_frsize, fs.f_bavail * fs.f_frsize),
                  guaranteed_reclaim_bytes=0,
                  caution="No activation. Same-disk copies consume space; ordinary VACUUM "
                          "may only allow internal reuse. Verify independent restore first.")
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        sys.exit("Tape storage evidence unavailable; no action taken.")
