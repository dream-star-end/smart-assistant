"""Optional, host-only receipts for narrow PR verifications. Never settle a ride."""
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

SHA = re.compile(r"[0-9a-f]{40}")
# Host-only / non-container surfaces that never require a user container restart.
# Never assume the rest of commercial/ (notably agent-sandbox/) is Master only.
HOST = re.compile(
    r"(?:docs/|scripts/|deploy/|evals/|apps/desktop/|\.github/|packages/web-react/|"
    r"packages/commercial/(?:scripts/|src/(?:http|ws)/))"
    r".+|(?:^|.*/)(?:SKILL\.md|[^/]+\.md)$|"
    # The same release receipt is rendered in the client, admitted by the
    # Master listener and read from PG. None are part of the container build.
    r"packages/client-core/src/chat/pure\.ts|"
    # Only the server listeners consume these helpers. Do not include
    # provisioning, dispatch or the rest of configRegistry/middleware.
    r"packages/commercial/src/(?:configRegistry/desktopReleaseSettings|middleware/(?:codexRelayTiming|codexUsageObservation))\.ts|"
    r"packages/commercial/src/(?:bootstrap/proxy/controlAndDesktopListeners|db/sessions/releaseVerifyLoad)\.ts"
)
TEST = re.compile(
    r"(?:packages/[\w./-]+/(?:__tests__|tests)/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?|"
    r"scripts/__tests__/[\w./-]+\.(?:test\.[cm]?[jt]sx?|py|sh)|"
    r"scripts/[\w./-]+\.test\.py)$"
)
TURN = re.compile(r"packages/gateway/src/session/(?:submitContextPrep|recallTrace|turnEvents|turnTerminal|turnFinalizer|"
                  r"turnCompletedPersist|turnRetryLoop|runnerFailure|submitLifecycle)\.ts")
REGULAR_MODES = frozenset({"000000", "100644", "100755"})


def classify(repo, live, want, locked):
    if not all(isinstance(s, str) and SHA.fullmatch(s) for s in (live, want, locked)):
        return "full"

    def git(*args):
        return subprocess.run(["git", "--no-replace-objects", "--literal-pathspecs", "-C", repo, *args],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
                              env={**os.environ, "GIT_NO_LAZY_FETCH": "1"}, timeout=1).stdout

    def changes(base, tip):
        fields = git("diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=none",
                     base, tip, "--").decode().split("\0")
        if fields.pop() or not 0 < len(fields) <= 512 or len(fields) % 2:
            raise ValueError("incomplete or oversized change")
        for meta in fields[::2]:
            modes = meta[1:].split(" ", 2)[:2]
            if not meta.startswith(":") or len(modes) != 2 or not all(m in REGULAR_MODES for m in modes):
                raise ValueError("not regular files")
        return fields[1::2]

    # A PR head, its squash/merge and a later release can all have different
    # trees. Verify want is included in live and matches locked paths.
    git("merge-base", "--is-ancestor", want, live)
    paths = changes(want + "^1", want)
    active = [p for p in paths if not TEST.fullmatch(p)]
    if not active:
        scope = "master"
    elif all(HOST.fullmatch(p) for p in active):
        scope = "master"
    elif all(TURN.fullmatch(p) for p in active):
        scope = "turn"
    else:
        return "full"
    base = git("merge-base", "--all", want + "^1", locked).decode().strip()
    if not SHA.fullmatch(base) or paths != changes(base, locked):
        return "full"
    if scope == "turn":
        # A rollback may predate a module's admission into the hot bundle.
        # Restrict to the deployed builder's explicit literal list, not HEAD.
        builder = git("show", live + ":packages/cli/scripts/build-turn-generation.mjs").decode()
        entries = re.findall(r"^const modules = \[((?:\s*'[\w/-]+'\s*,)+\s*)\]$", builder, re.M)
        if len(entries) != 1 or any("'" + p[len("packages/gateway/src/"):-3] + "'" not in entries[0]
                                    for p in active):
            return "full"
    return scope


SCHEMA = """CREATE TABLE IF NOT EXISTS release_verify_scope_v1(
 transport_id TEXT PRIMARY KEY, lease_id TEXT NOT NULL, want TEXT NOT NULL, locked TEXT NOT NULL,
 train_id TEXT NOT NULL, target TEXT NOT NULL, surface TEXT NOT NULL CHECK(surface IN ('full','master','turn')))"""


def refresh(db, repo, live, release):
    if not SHA.fullmatch(live) or not release:
        return
    train = db.execute("""SELECT id FROM train WHERE resource='deploy:selfhost'
        AND status='committed' AND finished_at IS NOT NULL AND target_sha=? AND rel_path=?
        AND NOT EXISTS(SELECT 1 FROM train WHERE resource='deploy:selfhost' AND status NOT IN ('committed','failed'))
        ORDER BY seq DESC LIMIT 1""", (live, release)).fetchone()
    if not train:
        return
    db.execute(SCHEMA)
    pending = db.execute("""SELECT o.transport_id,l.id,l.want_sha,json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')
        FROM outbox o JOIN lease l ON l.id=o.lease_id JOIN pr_lease p ON p.id=l.id
        JOIN release_subscription_v1 s ON s.lease_id=l.id AND s.session_key=o.target AND s.uid=l.owner_uid
        WHERE o.status='pending' AND o.kind='satisfied' AND o.target_kind='session'
          AND o.last_error='runtime_handoff' AND s.on_success='verify'
          AND l.mode='ride' AND l.resource='deploy:selfhost' AND l.status='satisfied' AND l.lane IN ('auto','fast')
          AND p.promoted_sha=l.want_sha AND p.status IN ('promoted','satisfied') AND p.owner_uid=l.owner_uid
          AND json_valid(l.result_json) AND json_valid(p.result_json)
          AND json_type(l.result_json,'$.request') IS NULL AND json_type(l.result_json,'$.releasePolicyBinding') IS NULL
          AND json_type(p.result_json,'$.prAutoMerge.enabled')='true'
          AND json_extract(p.result_json,'$.prAutoMerge.mergeMethod') IN ('squash','merge')
          AND json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')=json_extract(l.result_json,'$.prAutoMerge.lockedHeadSha')
          AND NOT EXISTS(SELECT 1 FROM release_verify_scope_v1 v WHERE v.transport_id=o.transport_id AND v.train_id=?)
        ORDER BY o.created_at LIMIT 8""", train).fetchall()
    for transport, key, want, locked in pending:
        try:
            surface = classify(repo, live, want, locked)
        except (OSError, ValueError, subprocess.SubprocessError):
            surface = "full"
        # Git never runs under the SQLite writer lock. The consumer repeats
        # identity / train / deployment checks, including after an idle hint.
        with db:
            db.execute("INSERT OR REPLACE INTO release_verify_scope_v1 VALUES(?,?,?,?,?,?,?)",
                       (transport, key, want, locked, train[0], live, surface))


if __name__ == "__main__":
    path, repo, live, release = sys.argv[1:]
    with sqlite3.connect(Path(path).as_uri() + "?mode=rw", uri=True, timeout=0.1) as conn:
        refresh(conn, repo, live, release)
