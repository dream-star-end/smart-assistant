/** Route B interactive runner. Same Box exec channel, fifo, write execs, stop
 * exec and stream-json stdio contract as the `claude -p` launch; only the Box
 * process changes: an interactive Claude Code in a tmux PTY, driven by the
 * oc-bridge mod (`box-bridge-mod/`), under a small host that turns the fifo
 * into the mod's input and the mod's frames into this exec's stdout.
 *
 * Node built-ins only: the bridge is spawned as plain node. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { type BoxBridgeMod, boxBridgeAssets, boxBridgeModRoot, skipBoxBridgeFile } from './boxBridgeBundle.js'
export {
  type BoxBridgeMod, type BoxCcRunner, assertRemoteCcInteractiveRunner, boxBridgeModDigest,
  boxBridgeModRoot, boxCcRunnerFromEnv,
} from './boxBridgeBundle.js'
import {
  BOX_CC_HOME,
  BOX_CC_REAP_FUNCTION,
  boxOfficialClaudeModel,
  boxReadOnlyClaudeArgs,
  type BoxCcControl,
  type BoxCcExecRequest,
} from './cursorBoxCcExec.js'

const SAFE_FLAG = new Set(['--model', '--resume', '--permission-mode'])
/** Interactive counterpart of remoteClaudeArgs: the same three adapter-owned
 * flags pass, the stream-json/-p flags do not. Bypass mode also passes the
 * setting that keeps its confirmation dialog away (P0: it blocks the TTY
 * before any hook runs). The host adds `--plugin-dir`. */
export function remoteInteractiveClaudeArgs(argv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag || !SAFE_FLAG.has(flag)) continue
    const value = argv[i + 1]
    if (!value || value.startsWith('-')) continue
    out.push(flag, flag === '--model' ? (boxOfficialClaudeModel(value) ?? value) : value)
    i++
    if (flag === '--permission-mode' && value === 'bypassPermissions') {
      out.push('--dangerously-skip-permissions', '--settings', '{"skipDangerousModePermissionPrompt":true}')
    }
  }
  return [...out, ...boxReadOnlyClaudeArgs(argv)]
}

function walk(dir: string, root: string, out: Record<string, Buffer>): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const rel = relative(root, path).split(sep).join('/')
    if (skipBoxBridgeFile(rel, name)) continue
    if (statSync(path).isDirectory()) walk(path, root, out)
    else out[rel] = readFileSync(path)
  }
}

export function loadBoxBridgeMod(root: string = boxBridgeModRoot()): BoxBridgeMod {
  const raw: Record<string, Buffer> = {}
  const bundle = join(root, 'oc-bridge')
  walk(bundle, bundle, raw)
  return { ...boxBridgeAssets(raw), hostPy: readFileSync(join(root, 'host.py'), 'utf8') }
}

/** Launch for the interactive runner. Same fifo discipline as
 * BOX_CC_LAUNCH_SCRIPT (one Claude per session, the fifo held open, the
 * previous launch reaped), with the host as the fifo's reader: the stop
 * exec's reap therefore ends the host, and the host ends its tmux session.
 * Run dir `<fifo>.d`, tmux session `oc-<hash>-<nonce>` on socket `oc-box`. */
export const BOX_CC_INTERACTIVE_LAUNCH_SCRIPT = [
  'set -eu',
  'fifo="$1"',
  'claude="$2"',
  'shift 2',
  ...BOX_CC_REAP_FUNCTION,
  'for old in "${fifo%.*.fifo}".*.fifo; do',
  '  if [ "$old" = "$fifo" ] || [ ! -p "$old" ]; then continue; fi',
  '  reap "$old"',
  // A host that was killed outright leaves its tmux session: end it by name.
  '  ob="${old##*/oc-box-cc-}"',
  '  ob="${ob%.fifo}"',
  '  tmux -L oc-box kill-session -t "=oc-${ob%%.*}-${ob##*.}" 2>/dev/null || true',
  '  rm -f "$old" "$old.in" "$old.seq" "$old.lock"',
  '  rm -rf "${old%.fifo}.d"',
  'done',
  'rm -f "$fifo" "$fifo.in" "$fifo.seq" "$fifo.lock"',
  'mkfifo -m 600 "$fifo"',
  'exec 3<>"$fifo"',
  'base="${fifo##*/oc-box-cc-}"',
  'base="${base%.fifo}"',
  'set +e',
  'python3 -c "$OC_BOX_HOST_PY" "${fifo%.fifo}.d" "oc-${base%%.*}-${base##*.}" "$claude" "$@" <"$fifo"',
  'status=$?',
  'set -e',
  'exec 3>&-',
  'rm -f "$fifo" "$fifo.in" "$fifo.seq" "$fifo.lock"',
  'exit "$status"',
].join('\n')

/** Ends one interactive host by the pid it wrote into its run dir, and only
 * if that pid's argv still names the run dir (no stale or substituted pid).
 * Unlike the stop exec it leaves the fifo alone: a stop that removes the
 * fifo while a launch is starting leaves the host reading a deleted path,
 * which no later reap can match. Exit 3: no host yet; 4/5: not that host. */
export const BOX_CC_INTERACTIVE_ABANDON_SCRIPT = [
  'set -eu',
  'run="${1%.fifo}.d"',
  'pidfile="$run/host.pid"',
  'if [ ! -f "$pidfile" ] || [ -L "$pidfile" ]; then exit 3; fi',
  'pid="$(cat "$pidfile")"',
  'case "$pid" in ""|*[!0-9]*) exit 4;; esac',
  'tr "\\000" "\\n" < "/proc/$pid/cmdline" 2>/dev/null | grep -qxF "$run" || exit 5',
  'kill -TERM "$pid" 2>/dev/null || true',
].join('\n')

export function boxCcInteractiveAbandonExec(control: BoxCcControl): BoxCcExecRequest {
  return {
    command: 'sh',
    args: ['-c', BOX_CC_INTERACTIVE_ABANDON_SCRIPT, 'sh', control.fifo],
    cwd: control.cwd,
    environment: { HOME: BOX_CC_HOME, PATH: BOX_CC_PATH },
  }
}

const BOX_CC_PATH = '/home/box/.local/bin:/home/box/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
/** The kernel refuses any single argv/env string over 128 KiB. */
const MAX_EXEC_STRING = 120 * 1024

const BOX_LOGIN_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

/** `profile`: the Box login the master chose. `default` (or none) leaves the launch exactly as
 * before; another name reaches the host as OC_BOX_CLAUDE_PROFILE, which checks that login on the
 * Box and runs claude with CLAUDE_CONFIG_DIR=$HOME/.claude-<name>. */
export function boxCcInteractiveLaunchExec(
  control: BoxCcControl,
  remoteArgs: readonly string[],
  mod: BoxBridgeMod,
  profile = 'default',
): BoxCcExecRequest {
  if (profile !== 'default' && !BOX_LOGIN_NAME.test(profile)) throw new Error('BOX_INTERACTIVE_PROFILE_INVALID')
  const environment: Record<string, string> = {
    HOME: BOX_CC_HOME,
    PATH: BOX_CC_PATH,
    LANG: 'C.UTF-8',
    OC_BOX_HOST_PY: mod.hostPy,
    OC_BOX_MOD_FILES: JSON.stringify(mod.files),
    OC_BOX_MOD_SHA256: mod.sha256,
    ...(profile !== 'default' ? { OC_BOX_CLAUDE_PROFILE: profile } : {}),
  }
  for (const value of Object.values(environment)) {
    if (Buffer.byteLength(value) > MAX_EXEC_STRING) throw new Error('BOX_INTERACTIVE_MOD_TOO_LARGE')
  }
  return {
    command: 'sh',
    args: ['-c', BOX_CC_INTERACTIVE_LAUNCH_SCRIPT, 'sh', control.fifo, control.remoteClaude, ...remoteArgs],
    cwd: control.cwd,
    environment,
  }
}
