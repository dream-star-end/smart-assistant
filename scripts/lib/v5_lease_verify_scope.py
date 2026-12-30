"""Only a proven host-only PR can skip runtime follow-up."""
import os
import re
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
    if not all(TEST.fullmatch(p) or HOST.fullmatch(p) for p in paths):
        return "full"
    base = git("merge-base", "--all", want + "^1", locked).decode().strip()
    if not SHA.fullmatch(base) or paths != changes(base, locked):
        return "full"
    return "master"


if __name__ == "__main__":
    try:
        sys.exit(0 if classify(*sys.argv[1:]) == "master" else 1)
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(1)
