"""Verify OCV5-1596 against the approved *Git objects*, including modes.

Used on the reviewed head and again on the exact queued merge. No local file
globs, path filters or workflow classifiers can change the product boundary.
"""
import hashlib
import os
import re
import subprocess
import sys

BASE = "97dd78bd534fcfbbcb622aec2856e604345a048e"
PREVIOUS = "ffb18a719efbfa92304d9efeb4e0210ab286eb65"
TOOLS = frozenset("""
scripts/deploy-v5.sh
scripts/lib/deploy-v5/01-cli-and-transport.sh
scripts/lib/deploy-v5/10-deploy-and-rollback.sh
scripts/lib/deploy-v5/12-p3-cohort-lanes.sh
scripts/lib/deploy-v5/13-mutation-supervisor.sh
scripts/lib/v5-commercial-bluegreen-stage.sh
scripts/lib/v5-commercial-strict-egress.sh
scripts/lib/v5-commercial-flow-scope.py
scripts/lib/v5-commercial-flow-rollout.sh
scripts/lib/v5-commercial-migration-prepare.sh
scripts/lib/v5-commercial-migration-prepare.py
scripts/lib/v5-commercial-flow-fence.py
scripts/lib/commercial_flow_bridge.py
scripts/__tests__/v5CommercialStrictEgress.test.mjs
scripts/__tests__/v5CommercialFlowRollout.test.mjs
scripts/__tests__/v5-commercial-migration-prepare.test.sh
scripts/__tests__/v5-commercial-flow-fence.test.py
scripts/__tests__/test_commercial_flow_bridge.py
docs/V5_DEV_PLAYBOOK.md
package.json
""".split())
ANCHOR = b"npx tsx scripts/check-script-test-orphan.ts && "
ADDED_TESTS = b"bash scripts/__tests__/v5-commercial-migration-prepare.test.sh && python3 -I -B scripts/__tests__/v5-commercial-flow-fence.test.py && python3 -I -B scripts/__tests__/test_commercial_flow_bridge.py && node --test scripts/__tests__/v5CommercialFlowRollout.test.mjs && "
FILES = ("flow_bridge.py", "project_seal.js", "studio_browser.js", "studio_runner.py")


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args])


def manifest(rev):
    paths = {}
    for rec in git("ls-tree", "-r", "-z", "--full-tree", rev).split(b"\0"):
        if rec:
            header, name = rec.split(b"\t", 1)
            paths[os.fsdecode(name)] = header
    return paths


def verify(target):
    git("merge-base", "--is-ancestor", BASE, target)
    base, new = manifest(BASE), manifest(target)
    changed = {name for name in base.keys() | new.keys() if base.get(name) != new.get(name)}
    if changed != TOOLS:
        raise ValueError(f"unexpected/missing paths: {sorted(changed ^ TOOLS)!r}")
    for name in changed:
        mode, kind, _ = new[name].split()
        if (mode not in (b"100644", b"100755") or kind != b"blob"
                or (name in base and base[name].split()[0] != mode)):
            raise ValueError(f"non-file or mode change: {name}")
    package = git("show", BASE + ":package.json")
    if (package.count(ANCHOR) != 1 or
            git("show", target + ":package.json") != package.replace(ANCHOR, ANCHOR + ADDED_TESTS)):
        raise ValueError("package.json must contain only the specific test registration")
    digest = hashlib.sha256()
    for path in sorted(new):
        if path not in TOOLS:
            digest.update(os.fsencode(path) + b"\0" + new[path] + b"\0")
    print(f"studio scope: base={BASE} head={target} paths={len(changed)} unchanged-manifest={digest.hexdigest()}")


def bridge_digest(target):
    if target != PREVIOUS:
        verify_source = BASE
    else:
        verify_source = PREVIOUS
    h = hashlib.sha256()
    for name in FILES:
        path = ":packages/commercial/flow-bridge/" + name
        content = git("show", target + path)
        if content != git("show", verify_source + path):
            raise ValueError("unapproved bridge bytes")
        h.update(name.encode() + b"\0" + hashlib.sha256(content).digest())
    print(h.hexdigest())


if __name__ == "__main__":
    if len(sys.argv) != 3 or not re.fullmatch("[a-f0-9]{40}", sys.argv[2]):
        sys.exit("expected action and full commit ID")
    action, sha = sys.argv[1:]
    if action == "verify":
        verify(sha)
    elif action == "bridge-digest":
        bridge_digest(sha)
    else:
        sys.exit("unknown action")
