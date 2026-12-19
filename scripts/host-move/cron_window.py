#!/usr/bin/env python3
"""Produce unsigned evidence from a sealed frozen snapshot on the trusted source."""
import argparse
import json
import os
from pathlib import Path
import subprocess as sp
import sys

import cron_proof
import cron_window_proof as proof
from snapshot import canonical, check, read_metadata, validate_context, verify

HERE = Path(__file__).resolve().parent
ENV = {"PATH":"/usr/bin:/bin", "LC_ALL":"C", "TZ":"UTC", "TSX_DISABLE_CACHE":"1"}


def evaluate(payload, ctx, manifest, plan, policy):
    start, end = proof.bounds(plan, ctx)
    policy_sha = proof.validate_policy(policy,ctx)
    entries = []
    reader = cron_proof.Frozen()
    for owner, uid in zip(policy, ctx["uids"]):
        row = dict(owner, yaml=None, lastRun={}, settled=[])
        reader.owner(payload/"volumes"/str(uid)/"data", projection=row)
        entries.append(row)
    ledger = cron_proof.report(ctx, manifest, reader.counts)
    data = canonical({"start":start,"end":end,"owners":entries})
    check(len(data) <= 32 << 20, "scheduler projection too large")
    # No configuration, plugins or executable paths are loaded from the bundle.
    cmd = ["/usr/bin/node", "--max-old-space-size=192", "--import", "tsx",
           str(HERE/"cron_window_eval.mjs")]
    child = sp.run(cmd, input=data, stdout=sp.PIPE, stderr=sp.DEVNULL,
                   cwd=HERE.parents[1], env=ENV, timeout=60)
    check(child.returncode == 0 and len(child.stdout) < 8192, "offline schedule evaluation refused")
    projected = json.loads(child.stdout)
    return proof.report(plan, ctx, manifest, ledger, policy_sha,
                        projected["decisionsSha256"], projected["counts"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("bundle", "context", "publisher", "plan", "policy"):
        parser.add_argument("--"+key, type=Path, required=True)
    args = parser.parse_args()
    check(args.bundle.is_absolute() and args.bundle.resolve() == args.bundle, "untrusted bundle path")
    for item in (args.context,args.publisher,args.plan,args.policy):
        check(not item.resolve().is_relative_to(args.bundle), "metadata must be independent")
    ctx, plan, policy = [cron_proof.strict_json(read_metadata(p))
                         for p in (args.context,args.plan,args.policy)]
    validate_context(ctx)
    manifest = verify(args.bundle,ctx,args.publisher)
    evidence = evaluate(args.bundle/"payload",ctx,manifest,plan,policy)
    check(verify(args.bundle,ctx,args.publisher) == manifest, "frozen snapshot drift")
    sys.stdout.buffer.write(canonical(evidence)+b"\n")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError,
            RuntimeError, sp.SubprocessError):
        print("sealed cron assessment rejected; do not sign",file=sys.stderr)
        sys.exit(1)
