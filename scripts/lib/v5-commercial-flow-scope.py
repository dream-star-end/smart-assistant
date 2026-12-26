"""Verify sealed Studio rollouts against the approved *Git objects*, including modes.

Used on the reviewed head and again on the exact queued merge. No local file
globs, path filters or workflow classifiers can change the product boundary.
"""
import contextlib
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


# OCV5-1607 is a second sealed snapshot, not an extension of the old tool list.
# Keep the reviewed OCV5-1596 head and squash verifiable under the original rules.
LEGACY_COMMITS = frozenset({
    "bdb132f563ce4d6366e69e6aa08edea7b0734f7d",
    "88944170f91a597829c5fe20492fb9f1f2de37e7",
})
SNAPSHOT = "5cfecac28a195ce30e4d024ea5f50198d8412009"
SNAPSHOT_TREE = "e4eea737b97f88bfd9ca504e3342be3802571cf3"
SNAPSHOT_DIGEST = "b1e9d34d6a36ba675cd1e037a8322b149d5682e6d8a5d8ab5b336f15abdebe7f"
SCOPE_FILES = frozenset({
    "scripts/lib/v5-commercial-migration-prepare.py",
    "scripts/__tests__/v5-commercial-migration-prepare.test.sh",
    "scripts/lib/v5-commercial-flow-scope.py",
    "scripts/__tests__/v5CommercialFlowRollout.test.mjs",
    "docs/V5_DEV_PLAYBOOK.md",
})

# OCV5-1612: the new worker is already part of the approved product snapshot.
# Only the release controllers, their tests and the runbook may differ from it.
PAIRED_PREVIOUS = "39bec9f0916edf1cec6478b2508f9301fa9dab86"
PAIRED_SNAPSHOT = "7bae3ccc738d62403956df70213f6707eef16767"
PAIRED_TREE = "137a2a13c411bb4fd119bb8a873461b1279cc1ce"
PAIRED_DIGEST = "f2e517f0bef59edf3feaeb3a81433908fa0995107e6eaa425e69b3bba94adcee"
PAIRED_OLD_BRIDGE = "92b2d3b58c94097c382dd346f652fcca856dc806712a5fdee42181ecdb7b1759"
PAIRED_NEW_BRIDGE = "ab365f491fc759117c17d6d8efa9f7236d495936b661e61fa9d613febade8bbc"
PAIRED_FILES = frozenset({
    "scripts/lib/commercial_flow_bridge.py",
    "scripts/__tests__/test_commercial_flow_bridge.py",
    "scripts/lib/v5-commercial-flow-scope.py",
    "scripts/lib/v5-commercial-flow-rollout.sh",
    "scripts/lib/v5-commercial-migration-prepare.sh",
    "scripts/__tests__/v5CommercialFlowRollout.test.mjs",
    "scripts/__tests__/v5CommercialStrictEgress.test.mjs",
    "scripts/__tests__/v5-commercial-migration-prepare.test.sh",
    "docs/V5_DEV_PLAYBOOK.md",
})


def verify_release(target):
    if target in LEGACY_COMMITS:
        verify(target)
        return PREVIOUS

    # Inspect the actual commit headers. No siblings, merge parents or follow-on
    # changes, even when an intervening commit was reverted to the same tree.
    if git("cat-file", "-t", target).strip() != b"commit":
        raise ValueError("expected a commit object")
    header = git("cat-file", "commit", target).split(b"\n\n", 1)[0]
    parents = [line for line in header.splitlines() if line.startswith(b"parent ")]
    if parents == [b"parent " + PAIRED_SNAPSHOT.encode()]:
        verify_snapshot(target, PAIRED_SNAPSHOT, PAIRED_TREE, PAIRED_FILES, PAIRED_DIGEST)
        if bridge_hash(PAIRED_PREVIOUS) != PAIRED_OLD_BRIDGE or bridge_hash(target) != PAIRED_NEW_BRIDGE:
            raise ValueError("unexpected paired-frame bridge digest")
        return PAIRED_PREVIOUS
    if parents != [b"parent " + SNAPSHOT.encode()]:
        raise ValueError("expected one direct child of the approved Studio snapshot")
    verify_snapshot(target, SNAPSHOT, SNAPSHOT_TREE, SCOPE_FILES, SNAPSHOT_DIGEST)
    return PREVIOUS


def verify_snapshot(target, snapshot, tree_id, allowed, expected_digest):
    if git("rev-parse", "--verify", snapshot + "^{tree}").strip() != tree_id.encode():
        raise ValueError("unexpected Studio snapshot tree")
    git("merge-base", "--is-ancestor", snapshot, target)
    base, new = manifest(snapshot), manifest(target)
    changed = {path for path in base.keys() | new.keys() if base.get(path) != new.get(path)}
    if changed != allowed:
        raise ValueError(f"unexpected/missing paths: {sorted(changed ^ allowed)!r}")
    for path in allowed:
        if not all(tree.get(path, b"").startswith(b"100644 blob ") for tree in (base, new)):
            raise ValueError(f"expected an existing regular file: {path}")

    # Recursive leaf listings omit empty trees. Require identical directory
    # names too; tree IDs of ancestors of the tool files necessarily differ.
    dirs = ("ls-tree", "-r", "-d", "-z", "--full-tree", "--name-only")
    if git(*dirs, snapshot) != git(*dirs, target):
        raise ValueError("unexpected Studio directory layout")
    digest = hashlib.sha256()
    for path in sorted(new):
        if path not in allowed:
            digest.update(os.fsencode(path) + b"\0" + new[path] + b"\0")
    if digest.hexdigest() != expected_digest:
        raise ValueError("unexpected Studio product manifest")
    print(f"studio scope: base={snapshot} head={target} paths={len(changed)} unchanged-manifest={digest.hexdigest()}")


def predecessor(target):
    # Machine-readable output: no digest or predecessor when the proof fails.
    with contextlib.redirect_stdout(None):
        return verify_release(target)


def bridge_hash(target):
    h = hashlib.sha256()
    for name in FILES:
        path = ":packages/commercial/flow-bridge/" + name
        content = git("show", target + path)
        h.update(name.encode() + b"\0" + hashlib.sha256(content).digest())
    return h.hexdigest()


def bridge_digest(target):
    actual = bridge_hash(target)
    if target == PAIRED_PREVIOUS:
        if actual != PAIRED_OLD_BRIDGE:
            raise ValueError("unexpected previous bridge digest")
    elif target != PREVIOUS:
        if predecessor(target) == PAIRED_PREVIOUS:
            if actual != PAIRED_NEW_BRIDGE:
                raise ValueError("unexpected paired-frame bridge digest")
        else:
            for name in FILES:
                path = ":packages/commercial/flow-bridge/" + name
                if git("show", target + path) != git("show", BASE + path):
                    raise ValueError("unapproved bridge bytes")
    return actual


if __name__ == "__main__":
    if len(sys.argv) != 3 or not re.fullmatch("[a-f0-9]{40}", sys.argv[2]):
        sys.exit("expected action and full commit ID")
    action, sha = sys.argv[1:]
    if action == "verify":
        verify_release(sha)
    elif action == "predecessor":
        print(predecessor(sha))
    elif action == "bridge-digest":
        print(bridge_digest(sha))
    else:
        sys.exit("unknown action")
