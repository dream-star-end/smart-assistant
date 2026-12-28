"""Verify OCV5-1596, OCV5-1607 and OCV5-1705 against the approved *Git objects*, including modes.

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


def verify(target, report=True):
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
    if report:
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


# OCV5-1705: a separate immutable business snapshot, not a union of lanes.
JOINT = "26f3f942993741a4b8494a06d0aff35f6368fc64"
JOINT_TREE = "c8784f130f0ad35cffec9dce1a751f296e1c9d65"
JOINT_DIGEST = "6b8e9f336905ae3f6b86be53dcfa62696a81ae5cd650e5827a632cb242d73276"
JOINT_PREVIOUS = "39bec9f0916edf1cec6478b2508f9301fa9dab86"
JOINT_OLD_BRIDGE = "92b2d3b58c94097c382dd346f652fcca856dc806712a5fdee42181ecdb7b1759"
JOINT_NEW_BRIDGE = "0596547c5e51e0cc139385b0694499b937c27274ad845036cd931103041317ae"
JOINT_FILES = frozenset({
    "scripts/lib/v5-commercial-flow-scope.py",
    "scripts/lib/v5-commercial-flow-rollout.sh",
    "scripts/lib/v5-commercial-migration-prepare.sh",
    "scripts/lib/v5-commercial-strict-egress.sh",
    "scripts/lib/commercial_flow_bridge.py",
    "scripts/__tests__/test_commercial_flow_bridge.py",
    "scripts/__tests__/v5-commercial-migration-prepare.test.sh",
    "scripts/__tests__/v5CommercialFlowRollout.test.mjs",
    "scripts/__tests__/v5CommercialStrictEgress.test.mjs",
    "docs/V5_DEV_PLAYBOOK.md",
})


def commit_parents(target):
    # Inspect the actual commit headers. No siblings, merge parents or follow-on
    # changes, even when an intervening commit was reverted to the same tree.
    if git("cat-file", "-t", target).strip() != b"commit":
        raise ValueError("expected a commit object")
    header = git("cat-file", "commit", target).split(b"\n\n", 1)[0]
    parents = [line for line in header.splitlines() if line.startswith(b"parent ")]
    return parents


def verify_release(target, report=True):
    if target in LEGACY_COMMITS:
        if report:
            verify(target)
        else:
            verify(target, report=False)
        return "legacy"
    parents = commit_parents(target)
    joint = parents == [b"parent " + JOINT.encode()]
    if joint:
        snapshot, tree_id, expected, files = JOINT, JOINT_TREE, JOINT_DIGEST, JOINT_FILES
    else:
        snapshot, tree_id, expected, files = SNAPSHOT, SNAPSHOT_TREE, SNAPSHOT_DIGEST, SCOPE_FILES
    if parents != [b"parent " + snapshot.encode()]:
        raise ValueError("expected one direct child of the approved Studio snapshot")
    if git("rev-parse", "--verify", snapshot + "^{tree}").strip() != tree_id.encode():
        raise ValueError("unexpected Studio snapshot tree")
    git("merge-base", "--is-ancestor", snapshot, target)
    base, new = manifest(snapshot), manifest(target)
    changed = {path for path in base.keys() | new.keys() if base.get(path) != new.get(path)}
    if changed != files:
        raise ValueError(f"unexpected/missing paths: {sorted(changed ^ files)!r}")
    for path in files:
        if not all(tree.get(path, b"").startswith(b"100644 blob ") for tree in (base, new)):
            raise ValueError(f"expected an existing regular file: {path}")

    # Recursive leaf listings omit empty trees. Require identical directory
    # names too; tree IDs of ancestors of the sealed files necessarily differ.
    dirs = ("ls-tree", "-r", "-d", "-z", "--full-tree", "--name-only")
    if git(*dirs, snapshot) != git(*dirs, target):
        raise ValueError("unexpected Studio directory layout")
    digest = hashlib.sha256()
    for path in sorted(new):
        if path not in files:
            digest.update(os.fsencode(path) + b"\0" + new[path] + b"\0")
    if digest.hexdigest() != expected:
        raise ValueError("unexpected Studio product manifest")
    if joint:
        old = manifest(JOINT_PREVIOUS)
        # Identity of the required list AND every migration blob/mode.
        for path in old.keys() | new.keys():
            if (path == "deploy/v5/release-metadata.json" or path.endswith(".sql")
                    or path.startswith("packages/commercial/src/db/migrations/")):
                if not old.get(path) or old.get(path) != new.get(path):
                    raise ValueError("not a zero-migration rollout")
        checked_digest(JOINT_PREVIOUS, JOINT_PREVIOUS, JOINT_OLD_BRIDGE)
        checked_digest(target, JOINT, JOINT_NEW_BRIDGE)
    if report:
        print(f"studio scope: base={snapshot} head={target} paths={len(changed)} unchanged-manifest={digest.hexdigest()}")
    return "1705" if joint else "legacy"


def checked_digest(target, verify_source, expected=None):
    h = hashlib.sha256()
    for name in FILES:
        path = ":packages/commercial/flow-bridge/" + name
        content = git("show", target + path)
        if content != git("show", verify_source + path):
            raise ValueError("unapproved bridge bytes")
        h.update(name.encode() + b"\0" + hashlib.sha256(content).digest())
    if expected is not None and h.hexdigest() != expected:
        raise ValueError("unexpected pinned bridge digest")
    return h.hexdigest()


def bridge_digest(target):
    if target == JOINT_PREVIOUS:
        print(checked_digest(target, JOINT_PREVIOUS, JOINT_OLD_BRIDGE))
    elif commit_parents(target) == [b"parent " + JOINT.encode()]:
        verify_release(target, report=False)
        print(JOINT_NEW_BRIDGE)
    else:
        print(checked_digest(target, PREVIOUS if target == PREVIOUS else BASE))


if __name__ == "__main__":
    if len(sys.argv) != 3 or not re.fullmatch("[a-f0-9]{40}", sys.argv[2]):
        sys.exit("expected action and full commit ID")
    action, sha = sys.argv[1:]
    if action == "verify":
        verify_release(sha)
    elif action == "batch":
        print(verify_release(sha, report=False))
    elif action == "bridge-digest":
        bridge_digest(sha)
    else:
        sys.exit("unknown action")
