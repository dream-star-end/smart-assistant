/** Box argv and FIFO framing shared by the print and interactive runners.
 * Only launch coordinates cross this boundary: the transport, credential
 * fields, filesystem and engine policies belong to the respective callers. */
import type { BoxCcExecRequest } from './boxExecWire.js'

export interface BoxCcLaunchTarget {
  remoteClaude: string
  fifo: string
  cwd: string
}

export const BOX_CC_HOME = '/home/box'
const BOX_CC_PATH =
  '/home/box/.local/bin:/home/box/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/** End the Claude that reads one fifo: the process whose stdin is that path.
 * The match is the shell's own `[ A -ef B ]` (same device and inode), never a
 * readlink per process: that forked once for every process on the Box and took
 * seconds under load, which made every bridge close wait out the stop-exec
 * timeout (OCV5-538 / OCV5-488).
 * The launch script keeps the fifo open, so closing a writer never ends it.
 * dash applies a foreground redirect to itself while the command runs, so the
 * launch shell is a reader too and goes with its Claude; callers remove the
 * fifo. TERM first; KILL whatever still reads the fifo two seconds later. */
export const BOX_CC_REAP_FUNCTION = [
  'reap() {',
  '  pids=""',
  '  for d in /proc/[0-9]*; do',
  '    if [ "$d/fd/0" -ef "$1" ]; then pids="$pids ${d#/proc/}"; fi',
  '  done',
  '  if [ -z "$pids" ]; then return 0; fi',
  '  kill -TERM $pids 2>/dev/null || true',
  '  n=0',
  '  while [ "$n" -lt 20 ]; do',
  '    alive=""',
  '    for p in $pids; do',
  '      if [ "/proc/$p/fd/0" -ef "$1" ]; then alive="$alive $p"; fi',
  '    done',
  '    if [ -z "$alive" ]; then return 0; fi',
  '    sleep 0.1',
  '    n=$((n + 1))',
  '  done',
  '  kill -KILL $alive 2>/dev/null || true',
  '}',
] as const

// A killed bridge leaves its Claude on the old FIFO. Reap stale readers
// before replacing it and hold both ends until the selected runner exits.
const openFifo = [
  'set -eu',
  'fifo="$1"',
  'claude="$2"',
  'shift 2',
  ...BOX_CC_REAP_FUNCTION,
  'for old in "${fifo%.*.fifo}".*.fifo; do',
  '  if [ "$old" = "$fifo" ] || [ ! -p "$old" ]; then continue; fi',
  '  reap "$old"',
]

const replaceFifo = [
  'done',
  'rm -f "$fifo" "$fifo.in" "$fifo.seq" "$fifo.lock"',
  'mkfifo -m 600 "$fifo"',
  'exec 3<>"$fifo"',
]

const closeFifo = [
  'status=$?',
  'set -e',
  'exec 3>&-',
  'rm -f "$fifo" "$fifo.in" "$fifo.seq" "$fifo.lock"',
  'exit "$status"',
]

export const BOX_CC_LAUNCH_SCRIPT = [
  ...openFifo,
  '  rm -f "$old" "$old.in" "$old.seq" "$old.lock"',
  ...replaceFifo,
  'set +e',
  '"$claude" "$@" <"$fifo"',
  ...closeFifo,
].join('\n')

/** The interactive host reads the FIFO in place of Claude and owns the
 * tmux session and run directory. Only it needs the stale session cleanup. */
export const BOX_CC_INTERACTIVE_LAUNCH_SCRIPT = [
  ...openFifo,
  // A host that was killed outright leaves its tmux session: end it by name.
  '  ob="${old##*/oc-box-cc-}"',
  '  ob="${ob%.fifo}"',
  '  tmux -L oc-box kill-session -t "=oc-${ob%%.*}-${ob##*.}" 2>/dev/null || true',
  '  rm -f "$old" "$old.in" "$old.seq" "$old.lock"',
  '  rm -rf "${old%.fifo}.d"',
  ...replaceFifo,
  'base="${fifo##*/oc-box-cc-}"',
  'base="${base%.fifo}"',
  'set +e',
  'python3 -c "$OC_BOX_HOST_PY" "${fifo%.fifo}.d" "oc-${base%%.*}-${base##*.}" "$claude" "$@" <"$fifo"',
  ...closeFifo,
].join('\n')

export function boxCcProcessEnvironment() {
  return { HOME: BOX_CC_HOME, PATH: BOX_CC_PATH }
}

export function boxCcLaunchEnvironment() {
  return { ...boxCcProcessEnvironment(), LANG: 'C.UTF-8' }
}

export function boxCcLaunchFrame(
  target: BoxCcLaunchTarget,
  remoteArgs: readonly string[],
  runner: 'p' | 'interactive',
  environment: Record<string, string>,
): BoxCcExecRequest {
  const script = runner === 'interactive' ? BOX_CC_INTERACTIVE_LAUNCH_SCRIPT : BOX_CC_LAUNCH_SCRIPT
  return {
    command: 'sh',
    args: ['-c', script, 'sh', target.fifo, target.remoteClaude, ...remoteArgs],
    cwd: target.cwd,
    environment,
  }
}
