#!/usr/bin/env python3
"""Single-self enrollment: one logical local slot, two distinct physical endpoints."""
import argparse
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import uuid

from handoff_policy import sha
from machine_identity import identity
from snapshot import Refused, canonical, check, digest, read_metadata, validate_context

CHECKOUT = "oc-v5-single-self-checkout/v2"
ADMISSION = "oc-v5-single-self-admission/v2"
NODE = "oc-v5-self-node/v2"

# Only a local, credential-free singleton. Never rename the special 'self'
# row, manufacture encrypted remote credentials or repoint historical FKs.
SELF_SQL = """
SELECT id::text FROM public.compute_hosts
 WHERE name='self' AND host='127.0.0.1' AND status='ready'
   AND ssh_password_nonce=''::bytea AND ssh_password_ct=''::bytea
   AND agent_psk_nonce=''::bytea AND agent_psk_ct=''::bytea
   AND ssh_fingerprint IS NULL AND agent_cert_pem IS NULL
   AND agent_cert_fingerprint_sha256 IS NULL
   AND agent_cert_not_before IS NULL AND agent_cert_not_after IS NULL
   AND egress_proxy_endpoint IS NULL AND expires_at IS NULL AND bridge_cidr IS NULL
   AND (SELECT count(*) FROM public.compute_hosts)=1
   AND NOT EXISTS(SELECT FROM public.agent_migrations WHERE phase NOT IN ('committed','rolled_back'))
   AND NOT EXISTS(SELECT FROM public.users WHERE pinned_host_uuid IS NOT NULL)
   AND NOT EXISTS(SELECT FROM public.claude_accounts WHERE egress_host_uuid IS NOT NULL)
"""


def endpoint(instance, logical, machine):
    # UUIDv8 custom layout: 122 digest bits, RFC variant. These are physical
    # endpoint keys in the signed v2 ledger, never compute_hosts FK values.
    raw = digest(canonical([NODE, instance, logical, machine]))[:32]
    return str(uuid.UUID(hex=raw[:12]+"8"+raw[13:16]+format((int(raw[16],16)&3)|8,"x")+raw[17:]))


def pair(instance, logical, source, target):
    check(all(sha(v) for v in (instance, source, target)) and source != target,
          "distinct authorized machines required")
    slot = uuid.UUID(logical)
    check(slot.int > 0 and str(slot) == logical, "invalid logical self")
    previous, following = (endpoint(instance, logical, v) for v in (source, target))
    check(len({previous, following, logical}) == 3, "ambiguous host identity")
    return {"logicalSelf": logical, "sourceHost": previous, "targetHost": following}


def bind(mapping, context):
    check(context["mode"] == "standby" and mapping == pair(
          context["instance"], mapping["logicalSelf"], context["source"], context["target"]),
          "wrong single-self binding")


def mapping(record):
    keys = ["sourceHost", "targetHost"]
    if "logicalSelf" in record:
        keys.append("logicalSelf")
    return {k: record[k] for k in keys}


def single(batch):
    if "logicalSelf" not in batch:
        check(batch.get("domain") != CHECKOUT, "missing single-self identity")
        return False
    check(batch["domain"] == CHECKOUT, "unexpected single-self identity")
    bind(mapping(batch), batch)
    return True


def owner(batch):
    return batch["logicalSelf"] if single(batch) else batch["sourceHost"]


def local_target(batch):
    return batch["logicalSelf"] if single(batch) else batch["targetHost"]


def topology_locks(batch):
    # users, compute_hosts and agent_containers are already locked by the
    # admission transaction; close the other two topology predicates as well.
    return ("LOCK TABLE public.agent_migrations, public.claude_accounts IN SHARE MODE;"
            if single(batch) else "")


def source_record(ctx, instance):
    validate_context(ctx)
    check(os.getuid() == os.geteuid() == 0 and ctx["edition"] == "selfhost"
          and ctx["source"] == identity() and ctx["source"] != ctx["target"]
          and Path("/opt/openclaude/openclaude-v5-selfhost-live").is_symlink(),
          "verified selfhost source required")
    sql = ("BEGIN READ ONLY; SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='5s';"
           + SELF_SQL+"; ROLLBACK;")
    rows = sp.check_output(["runuser","-u","postgres","--","psql","-XqAtw",
                            "-v","ON_ERROR_STOP=1","-h","/var/run/postgresql","-p","5432",
                            "-d","openclaude_v5_selfhost","-c",sql], env={"PATH":"/usr/bin:/usr/sbin:/bin",
                            "LC_ALL":"C"}, stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=12,
                            text=True).splitlines()
    check(len(rows) == 1, "ineligible or ambiguous selfhost")
    return pair(instance, rows[0], ctx["source"], ctx["target"])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--context", type=Path, required=True)
    cli.add_argument("--instance", required=True)
    args = cli.parse_args()
    try:
        print(canonical(source_record(json.loads(read_metadata(args.context)), args.instance)).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, sp.SubprocessError) as exc:
        print(json.dumps({"canCutover":False,"rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
