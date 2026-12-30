#!/usr/bin/env bash
# Personal development only: one short, named-file Node test batch per volume.
# Never replace host dependencies, run npm install, or retry a failed test.
set -euo pipefail
die() { echo "v5-local-test: $*" >&2; exit 2; }
(( $# >= 1 && $# <= 8 )) || die "usage: scripts/v5-local-test.sh <1-8 unit .test.ts/.test.js files>"
root="$(pwd -P)"
loader="$(dirname "$(realpath -e "$0")")/lib/v5-local-test.mjs"
runtime="${OC_V5_LOCAL_TEST_RUNTIME:-/opt/openclaude}"
[[ -f package.json && -f package-lock.json && -f "$runtime/package-lock.json" ]] ||
  die "run in a worktree root with the container runtime"
cmp -s package-lock.json "$runtime/package-lock.json" || die "runtime lock differs; use the normal host checks"
files=()
for arg; do
  f="$(realpath -e -- "$arg")" || die "missing test: $arg"
  [[ "$f" == "$root/"* && -f "$f" && "$f" != */node_modules/* &&
     "$f" =~ \.test\.[cm]?[jt]sx?$ && ! "$f" =~ \.(integ|integration|e2e|browser)\.test\. ]] ||
    die "expected a concrete unit test in this worktree: $arg"
  files+=("$f")
done

# Use the same directory across sessions even with a temporary engine HOME.
locks=/home/agent/.openclaude
[[ -w "$locks" ]] || locks="$HOME"
mkdir -p -m 700 "$locks/.v5-unit-lane"
# Optional admin-staged, versioned package-local dependencies omitted from
# the runtime image. This is a private view, never a worktree/donor rewrite.
cache="$locks/.v5-unit-lane/$(sha256sum package-lock.json | cut -d' ' -f1)"
if [[ -f "$cache/package-lock.json" && "$cache/node_modules" -ef "$runtime/node_modules" ]] &&
   cmp -s package-lock.json "$cache/package-lock.json"; then
  runtime="$cache"
fi
exec 9<"$locks/.v5-unit-lane"
flock -w 20 9 || { echo "v5-local-test: local lane busy; not started" >&2; exit 75; }
awk '/^MemAvailable:/ {ok=($2>=2560000)} END {exit !ok}' /proc/meminfo ||
  { echo "v5-local-test: low memory; not started" >&2; exit 75; }
unset NODE_PATH NODE_OPTIONS NODE_TEST_CONTEXT
export OC_V5_LOCAL_TEST_RUNTIME="$runtime"
exec nice -n 15 ionice -c3 timeout -k 3s 90s node --max-old-space-size=768 --import "$loader" \
  --test --test-concurrency=1 "${files[@]}"
