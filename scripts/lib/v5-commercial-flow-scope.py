"""Verify OCV5-1596 and OCV5-1607 against the approved *Git objects*, including modes.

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


def verify_release(target):
    if target in LEGACY_COMMITS:
        return verify(target)

    # Inspect the actual commit headers. No siblings, merge parents or follow-on
    # changes, even when an intervening commit was reverted to the same tree.
    if git("cat-file", "-t", target).strip() != b"commit":
        raise ValueError("expected a commit object")
    header = git("cat-file", "commit", target).split(b"\n\n", 1)[0]
    parents = [line for line in header.splitlines() if line.startswith(b"parent ")]
    if parents != [b"parent " + SNAPSHOT.encode()]:
        raise ValueError("expected one direct child of the approved Studio snapshot")
    if git("rev-parse", "--verify", SNAPSHOT + "^{tree}").strip() != SNAPSHOT_TREE.encode():
        raise ValueError("unexpected Studio snapshot tree")
    git("merge-base", "--is-ancestor", SNAPSHOT, target)
    base, new = manifest(SNAPSHOT), manifest(target)
    changed = {path for path in base.keys() | new.keys() if base.get(path) != new.get(path)}
    if changed != SCOPE_FILES:
        raise ValueError(f"unexpected/missing paths: {sorted(changed ^ SCOPE_FILES)!r}")
    for path in SCOPE_FILES:
        if not all(tree.get(path, b"").startswith(b"100644 blob ") for tree in (base, new)):
            raise ValueError(f"expected an existing regular file: {path}")

    # Recursive leaf listings omit empty trees. Require identical directory
    # names too; tree IDs of ancestors of the five files necessarily differ.
    dirs = ("ls-tree", "-r", "-d", "-z", "--full-tree", "--name-only")
    if git(*dirs, SNAPSHOT) != git(*dirs, target):
        raise ValueError("unexpected Studio directory layout")
    digest = hashlib.sha256()
    for path in sorted(new):
        if path not in SCOPE_FILES:
            digest.update(os.fsencode(path) + b"\0" + new[path] + b"\0")
    if digest.hexdigest() != SNAPSHOT_DIGEST:
        raise ValueError("unexpected Studio product manifest")
    print(f"studio scope: base={SNAPSHOT} head={target} paths={len(changed)} unchanged-manifest={digest.hexdigest()}")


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
        verify_release(sha)
    elif action == "bridge-digest":
        bridge_digest(sha)
    else:
        sys.exit("unknown action")
