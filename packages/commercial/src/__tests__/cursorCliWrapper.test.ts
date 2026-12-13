import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CURSOR_ENGINE_MODELS } from '../../../protocol/src/engineModels.js'
import { uniqueCursorAccountIdFromSlotResults } from '../account-pool/cursorQuota.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const sourceWrapper = join(
  root,
  'packages/commercial/agent-sandbox/platform-runtime/bin/oc-cursor.sh',
)
const dockerfile = join(root, 'packages/commercial/agent-sandbox/Dockerfile.openclaude-runtime')
const buildImageScript = join(root, 'packages/commercial/agent-sandbox/build-image.sh')
const tempRoots: string[] = []

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(): {
  dir: string
  wrapper: string
  auth: string
  capture: string
  env: NodeJS.ProcessEnv
} {
  const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-wrapper-test-'))
  tempRoots.push(dir)
  const fakeBin = join(dir, 'cursor-agent')
  const fakeProbe = join(dir, 'curl')
  const authDir = join(dir, 'auth')
  const auth = join(authDir, 'api-key')
  const capture = join(dir, 'capture')
  const binDir = join(dir, 'bin')
  const home = join(dir, 'home')
  const ocHome = join(home, '.openclaude')
  mkdirSync(ocHome, { recursive: true })
  mkdirSync(authDir)
  mkdirSync(capture)
  mkdirSync(binDir)
  chmodSync(authDir, 0o700)
  writeFileSync(auth, 'crsr_dummy\n', { mode: 0o600 })
  chmodSync(auth, 0o600)

  writeFileSync(
    fakeBin,
    `#!/bin/sh
set -eu
[ -n "\${CURSOR_API_KEY:-}" ]
printf '%s\\n' "$HOME" > "$OC_CURSOR_TEST_CAPTURE/home"
printf '%s\\n' "$@" > "$OC_CURSOR_TEST_CAPTURE/argv"
printf '%s\\n' "\${OPENCLAUDE_CURSOR_MCP_CONFIG-unset}" > "$OC_CURSOR_TEST_CAPTURE/mcp-env"
printf '%s\\n' "\${OPENCLAUDE_CURSOR_RESUME_ID-unset}" > "$OC_CURSOR_TEST_CAPTURE/resume-env"
printf '%s\\n' "\${CURSOR_AGENT_DISABLE_DEBUG_LOG-unset}" > "$OC_CURSOR_TEST_CAPTURE/disable-debug"
/usr/bin/env > "$OC_CURSOR_TEST_CAPTURE/env"
if [ "\${OC_CURSOR_TEST_STDERR:-0}" = 1 ]; then
  printf 'FAKE_DEBUG_LINE\\n' >&2
fi
if [ -L "$HOME/.config/cursor/chats" ]; then
  /usr/bin/readlink "$HOME/.config/cursor/chats" > "$OC_CURSOR_TEST_CAPTURE/chats-link"
elif [ -e "$HOME/.config/cursor/chats" ]; then
  printf '%s\\n' "not-symlink" > "$OC_CURSOR_TEST_CAPTURE/chats-link"
else
  printf '%s\\n' "missing" > "$OC_CURSOR_TEST_CAPTURE/chats-link"
fi
if [ -f "$HOME/.cursor/mcp.json" ]; then
  /bin/cp "$HOME/.cursor/mcp.json" "$OC_CURSOR_TEST_CAPTURE/mcp.json"
fi
printf '%s\\n' "\${OPENCLAUDE_CURSOR_HOOKS_JSON-unset}" > "$OC_CURSOR_TEST_CAPTURE/hooks-env"
if [ -f "$HOME/.cursor/hooks.json" ]; then
  /bin/cp "$HOME/.cursor/hooks.json" "$OC_CURSOR_TEST_CAPTURE/hooks.json"
fi
/bin/mkdir -p "$HOME/.config/cursor"
printf '%s\\n' "\${CURSOR_API_KEY}" > "$HOME/.config/cursor/auth.json"
printf '%s\\n' "\${CURSOR_API_KEY}" > "$OC_CURSOR_TEST_CAPTURE/key"
[ ! -e /proc/self/fd/8 ] || : > "$OC_CURSOR_TEST_CAPTURE/cli-fd8-leaked"
case "\${HTTPS_PROXY:-}" in
  http://*) printf '%s\\n' proxy >> "$OC_CURSOR_TEST_CAPTURE/child-routes" ;;
  *) printf '%s\\n' direct >> "$OC_CURSOR_TEST_CAPTURE/child-routes" ;;
esac
if [ -n "\${OC_CURSOR_TEST_FAIL_ON_KEY:-}" ] && [ "\${CURSOR_API_KEY}" = "\${OC_CURSOR_TEST_FAIL_ON_KEY}" ]; then
  printf '%s\\n' '{"type":"result","subtype":"error_during_execution","error":"injected"}'
  exit 1
fi
if [ "\${OC_CURSOR_TEST_SLEEP:-0}" = 1 ]; then
  trap 'printf term > "$OC_CURSOR_TEST_CAPTURE/term"; exit 143' TERM
  : > "$OC_CURSOR_TEST_CAPTURE/ready"
  while :; do sleep 1; done
fi
if [ "\${OC_CURSOR_TEST_ORPHAN:-0}" = 1 ]; then
  (
    trap 'printf term > "$OC_CURSOR_TEST_CAPTURE/orphan-term"; exit 0' TERM
    : > "$OC_CURSOR_TEST_CAPTURE/orphan-ready"
    while :; do sleep 1; done
  ) </dev/null >/dev/null 2>&1 &
  while [ ! -f "$OC_CURSOR_TEST_CAPTURE/orphan-ready" ]; do sleep 0.01; done
  exit 0
fi
if [ "\${OC_CURSOR_TEST_DETACHED_LOCK:-0}" = 1 ]; then
  /usr/bin/setsid /bin/sh -c '
    [ ! -e /proc/self/fd/8 ] || : > "$1/descendant-fd8-leaked"
    : > "$1/detached-ready"
    /bin/sleep 10
  ' sh "$OC_CURSOR_TEST_CAPTURE" </dev/null >/dev/null 2>&1 &
  printf '%s\n' "$!" > "$OC_CURSOR_TEST_CAPTURE/detached-pid"
  while [ ! -f "$OC_CURSOR_TEST_CAPTURE/detached-ready" ]; do sleep 0.01; done
  exit 0
fi
printf '%s\\n' '{"type":"thinking","text":"checking"}'
printf '%s\\n' '{"type":"assistant","text":"done"}'
printf '%s\\n' '{"type":"result","subtype":"success","usage":{"inputTokens":1,"outputTokens":1}}'
`,
    { mode: 0o755 },
  )
  chmodSync(fakeBin, 0o755)
  writeFileSync(
    join(dir, '.openclaude-scoped-sand-v1'),
    `OPENCLAUDE_SCOPED_SAND_V1 ${'a'.repeat(64)}\n`,
    { mode: 0o444 },
  )

  writeFileSync(
    fakeProbe,
    `#!/bin/sh
set -eu
kind=direct
for arg in "$@"; do
  [ "$arg" != "--proxy" ] || kind=proxy
done
count_file="$OC_CURSOR_TEST_CAPTURE/$kind-probe-count"
count=0
[ ! -f "$count_file" ] || count=$(/bin/cat "$count_file")
count=$((count + 1))
printf '%s\n' "$count" > "$count_file"
printf '%s\n' "$@" > "$OC_CURSOR_TEST_CAPTURE/$kind-probe-argv.$count"
/usr/bin/env > "$OC_CURSOR_TEST_CAPTURE/$kind-probe-env.$count"
[ -z "\${OC_CURSOR_TEST_PROBE_SLEEP:-}" ] || /bin/sleep "$OC_CURSOR_TEST_PROBE_SLEEP"
if [ "$kind" = direct ]; then
  mode=\${OC_CURSOR_TEST_DIRECT_MODE:-ok}
else
  mode=\${OC_CURSOR_TEST_PROXY_MODE:-ok}
fi
case "$mode" in
  ok) exit 0 ;;
  fail) exit 7 ;;
  fail-once) [ "$count" -gt 1 ] ;;
  fail-after-one) [ "$count" -le 1 ] ;;
  fail-after-two) [ "$count" -le 2 ] ;;
  *) exit 64 ;;
esac
`,
    { mode: 0o755 },
  )
  chmodSync(fakeProbe, 0o755)

  const wrapper = join(dir, 'oc-cursor')
  const rewritten = readFileSync(sourceWrapper, 'utf8')
    .replace(
      'cursor_bin=/opt/cursor-agent/versions/2026.12.10-bbb5732/cursor-agent',
      `cursor_bin=${fakeBin}`,
    )
    .replace('auth_file=/run/oc/cursor-auth/api-key', `auth_file=${auth}`)
    .replace('cursor_probe_bin=/usr/bin/curl', `cursor_probe_bin=${fakeProbe}`)
    .replace(
      'cursor_route_dir=/tmp/openclaude-cursor-egress.$cursor_runtime_uid',
      `cursor_route_dir=${join(dir, 'egress-state')}`,
    )
    .replaceAll('/usr/bin/sudo -n /usr/bin/test -f', '/usr/bin/test -f')
    .replaceAll('/usr/bin/sudo -n /bin/ls', '/bin/ls')
    .replaceAll('/usr/bin/sudo -n /bin/cat', '/bin/cat')
    .replaceAll('/usr/bin/sudo -n /usr/bin/stat', '/usr/bin/stat')
  writeFileSync(wrapper, rewritten, { mode: 0o755 })
  chmodSync(wrapper, 0o755)
  return {
    dir,
    wrapper,
    auth,
    capture,
    env: {
      ...process.env,
      HOME: home,
      OPENCLAUDE_HOME: ocHome,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      OC_CURSOR_TEST_CAPTURE: capture,
      OC_CURSOR_ALLOW_LEGACY_POOL: '1',
    },
  }
}

describe('oc-cursor wrapper', () => {
  test('pins a checksum-verified official build in the immutable runtime image', () => {
    const source = readFileSync(dockerfile, 'utf8')
    const buildSource = readFileSync(buildImageScript, 'utf8')
    const wrapperSource = readFileSync(sourceWrapper, 'utf8')
    assert.match(source, /OC_CURSOR_AGENT_VERSION=2026\.12\.10-bbb5732/)
    assert.match(source, /ARG OC_INCLUDE_CURSOR=0/)
    assert.match(source, /if \[ "\$OC_INCLUDE_CURSOR" = "1" \]/)
    assert.match(
      source,
      /OC_CURSOR_AGENT_SHA256=05cc4609d415b89d2ef087739d98c08c1cef8e01f96ffaf8ead766bab7794df5/,
    )
    assert.match(source, /sha256sum -c -/)
    assert.match(source, /chmod -R a-w "\$install_root"/)
    assert.match(source, /cursor-agent --version/)
    assert.match(source, /patch-cursor-agent-sand\.mjs/)
    assert.match(source, /OPENCLAUDE_SCOPED_SAND_V1/)
    assert.match(buildSource, /CURSOR_AGENT_VERSION="2026\.12\.10-bbb5732"/)
    assert.match(
      wrapperSource,
      /\[ -x "\$cursor_bin" \] \|\| cursor_bin=\/opt\/cursor-agent\/versions\/2026\.12\.10-878bda3\/cursor-agent/,
    )
    assert.match(
      wrapperSource,
      /\[ -x "\$cursor_bin" \] \|\| cursor_bin=\/opt\/cursor-agent\/versions\/2026\.12\.04-3564be9\/cursor-agent/,
    )
    assert.match(
      wrapperSource,
      /\/usr\/bin\/sudo -n \/usr\/bin\/test -f "\$auth_file" 2>\/dev\/null/,
    )
    assert.doesNotMatch(wrapperSource, /\[ -e "\$auth_file" \]/)
    assert.match(
      buildSource,
      /CURSOR_AGENT_SHA256="05cc4609d415b89d2ef087739d98c08c1cef8e01f96ffaf8ead766bab7794df5"/,
    )
    assert.match(buildSource, /oc\.runtime\.include_cursor=\$\{OC_INCLUDE_CURSOR:-0\}/)
    assert.match(buildSource, /OC_INCLUDE_CURSOR=\$\{OC_INCLUDE_CURSOR:-0\}/)
  })

  // Absolute paths make executable resolution deterministic, but they also
  // make a tool that is absent from the runtime image exit 127 — and every
  // call in the termination path is followed by `|| true`. That is how
  // /bin/kill (procps, which the image does not install) turned the whole
  // Stop path into dead code that still passed on a developer host.
  test('never depends on an absolute-path tool it has not asserted is present', () => {
    const wrapperSource = readFileSync(sourceWrapper, 'utf8')
    const declaration = wrapperSource.match(/for required_tool in ([\s\S]*?); do/)
    assert.ok(declaration, 'the wrapper must assert its required tools up front')
    const declared = new Set(declaration[1]!.split(/\s+/).filter((token) => token.startsWith('/')))
    const body = wrapperSource
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n')
      .replace(/for required_tool in [\s\S]*?; do/, '')
    const invoked = new Set(body.match(/\/(?:usr\/)?bin\/[A-Za-z0-9_.-]+/g) ?? [])
    // These two resolve SELF_ROOT before `die` exists, and their absence is
    // already fatal through the `[ -d "$SELF_ROOT" ]` guard.
    invoked.delete('/usr/bin/dirname')
    invoked.delete('/usr/bin/readlink')
    assert.deepEqual([...invoked].filter((tool) => !declared.has(tool)).sort(), [])

    assert.doesNotMatch(
      body,
      /\/bin\/kill/,
      'kill must stay the shell builtin: /bin/kill is procps, absent from the runtime image',
    )
    assert.match(body, /kill -TERM "-\$child_pid"/)
    assert.match(body, /kill -KILL "-\$child_pid"/)
  })

  test('fails closed when the runtime image lacks a tool it invokes by absolute path', () => {
    const f = fixture()
    const broken = join(f.dir, 'oc-cursor-missing-tool')
    writeFileSync(
      broken,
      readFileSync(f.wrapper, 'utf8').replace('/usr/bin/stat', '/usr/bin/oc-absent-tool'),
      { mode: 0o755 },
    )
    chmodSync(broken, 0o755)
    const result = spawnSync(broken, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /runtime image is missing \/usr\/bin\/oc-absent-tool/)
  })

  test('injects the key only into a one-shot child and preserves stream-json output byte-for-byte', () => {
    const f = fixture()
    const result = spawnSync(
      f.wrapper,
      [
        '--model',
        'composer-2.5-fast',
        '--mode',
        'plan',
        '--force',
        '--',
        'inspect',
        'this',
        'diff',
      ],
      { cwd: f.dir, env: f.env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      '{"type":"thinking","text":"checking"}\n' +
        '{"type":"assistant","text":"done"}\n' +
        '{"type":"result","subtype":"success","usage":{"inputTokens":1,"outputTokens":1}}\n',
    )
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /crsr_dummy/)

    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.deepEqual(argv, [
      '--force',
      '--mode',
      'plan',
      '--model',
      'composer-2.5-fast',
      '-p',
      '--trust',
      '--workspace',
      f.dir,
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--',
      'inspect this diff',
    ])
    const ephemeralHome = readFileSync(join(f.capture, 'home'), 'utf8').trim()
    assert.ok(ephemeralHome.startsWith('/tmp/openclaude-cursor.'))
    assert.equal(spawnSync('test', ['!', '-e', ephemeralHome]).status, 0)
    assert.doesNotMatch(readFileSync(join(f.capture, 'argv'), 'utf8'), /crsr_dummy/)
  })


  test('advisor read-only turns remove write, shell, worker and mode-switch tool kinds', () => {
    const f = fixture()
    const result = spawnSync(f.wrapper, ['--mode', 'ask', '--', 'review only'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_ADVISOR_READ_ONLY: '1' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.ok(argv.includes('--mode'))
    assert.equal(argv.includes('--force'), false)
    const tools = argv[argv.indexOf('--allowed-tools') + 1]!.split(',')
    for (const name of ['read_tool_call', 'grep_tool_call', 'mcp_tool_call', 'get_mcp_tools_tool_call']) assert.ok(tools.includes(name), name)
    for (const name of ['shell_tool_call', 'edit_tool_call', 'delete_tool_call', 'task_tool_call', 'switch_mode_tool_call', 'generate_image_tool_call']) assert.equal(tools.includes(name), false, name)
  })

  test('copies one validated adapter hooks.json and unsets the source env', () => {
    const f = fixture()
    const hooks = join(f.dir, 'adapter-hooks.json')
    const body = '{"version":1,"hooks":{"beforeShellExecution":[]}}\n'
    writeFileSync(hooks, body, { mode: 0o600 })
    chmodSync(hooks, 0o600)

    const result = spawnSync(f.wrapper, ['--', 'use platform skill'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_CURSOR_HOOKS_JSON: hooks },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'hooks.json'), 'utf8'), body)
    assert.equal(readFileSync(join(f.capture, 'hooks-env'), 'utf8').trim(), 'unset')
    assert.equal(statSync(hooks).mode & 0o777, 0o600)
  })

  test('missing hooks.json fails open and still launches Cursor', () => {
    const f = fixture()
    const result = spawnSync(f.wrapper, ['--', 'use platform skill'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_CURSOR_HOOKS_JSON: join(f.dir, 'missing-hooks.json') },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /fail-open/)
    assert.equal(existsSync(join(f.capture, 'hooks.json')), false)
    assert.equal(readFileSync(join(f.capture, 'hooks-env'), 'utf8').trim(), 'unset')
  })

  test('prefers direct egress and scrubs inherited proxy variables', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const polluted = {
      ...f.env,
      HTTPS_PROXY: 'http://attacker.invalid:1',
      HTTP_PROXY: 'http://attacker.invalid:2',
      ALL_PROXY: 'socks5://attacker.invalid:3',
      NO_PROXY: 'attacker.invalid',
      https_proxy: 'http://attacker.invalid:4',
      http_proxy: 'http://attacker.invalid:5',
      all_proxy: 'socks5://attacker.invalid:6',
      no_proxy: 'attacker.invalid',
    }

    const result = spawnSync(f.wrapper, ['--model', 'cursor-grok-4.6-high', '--', 'hello'], {
      cwd: f.dir,
      env: polluted,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const childEnv = readFileSync(join(f.capture, 'env'), 'utf8')
    assert.doesNotMatch(childEnv, /^(?:https?|all)_proxy=/im)
    assert.match(childEnv, /^NO_PROXY=127\.0\.0\.1,localhost,::1,172\.31\.0\.1$/m)
    const probeEnv = readFileSync(join(f.capture, 'direct-probe-env.1'), 'utf8')
    assert.doesNotMatch(probeEnv, /^(?:https?|all|no)_proxy=/im)
    const probeArgv = readFileSync(join(f.capture, 'direct-probe-argv.1'), 'utf8').trim().split('\n')
    assert.equal(probeArgv[0], '-q')
    assert.ok(probeArgv.includes('--noproxy'))
    assert.ok(probeArgv.includes('*'))
    assert.equal(existsSync(join(f.capture, 'proxy-probe-count')), false)
    assert.equal(existsSync(join(f.capture, 'cli-fd8-leaked')), false)
  })

  test('requires two direct failures, validates the fixed proxy twice, then holds it sticky', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)

    const failedOver = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_DIRECT_MODE: 'fail' },
      encoding: 'utf8',
    })
    assert.equal(failedOver.status, 0, failedOver.stderr)
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '2')
    assert.equal(readFileSync(join(f.capture, 'proxy-probe-count'), 'utf8').trim(), '2')
    assert.match(readFileSync(join(f.dir, 'egress-state', 'route.state'), 'utf8'), /^proxy \d+\n$/)
    assert.match(readFileSync(join(f.capture, 'env'), 'utf8'), /^HTTPS_PROXY=http:\/\/172\.31\.0\.1:18992$/m)

    const sticky = spawnSync(f.wrapper, ['--', 'hello again'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_DIRECT_MODE: 'ok' },
      encoding: 'utf8',
    })
    assert.equal(sticky.status, 0, sticky.stderr)
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '2')
    assert.equal(readFileSync(join(f.capture, 'proxy-probe-count'), 'utf8').trim(), '3')
    assert.deepEqual(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim().split('\n'), [
      'proxy',
      'proxy',
    ])
  })

  test('one direct probe failure does not switch IP or touch the backup', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_DIRECT_MODE: 'fail-once' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '2')
    assert.equal(existsSync(join(f.capture, 'proxy-probe-count')), false)
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')
  })

  test('expired proxy lease needs two direct successes before a drained switch back', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    mkdirSync(join(f.dir, 'egress-state'), { mode: 0o700 })
    writeFileSync(join(f.dir, 'egress-state', 'route.state'), 'proxy 1\n', { mode: 0o600 })
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '4')
    assert.equal(readFileSync(join(f.dir, 'egress-state', 'route.state'), 'utf8'), 'direct 0\n')
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')
  })

  test('does not renew an expired lease when direct is unconfirmed and proxy is dead', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    mkdirSync(join(f.dir, 'egress-state'), { mode: 0o700 })
    const state = join(f.dir, 'egress-state', 'route.state')
    writeFileSync(state, 'proxy 1\n', { mode: 0o600 })
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OC_CURSOR_TEST_DIRECT_MODE: 'fail',
        OC_CURSOR_TEST_PROXY_MODE: 'fail',
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /direct recovery is unconfirmed and backup proxy is unreachable/)
    assert.equal(readFileSync(state, 'utf8'), 'proxy 1\n')
    assert.equal(existsSync(join(f.capture, 'child-routes')), false)
  })

  test('rejects tampered route state and a lease beyond the 15 minute bound', () => {
    for (const stateBody of ['proxy 9999999999\n', 'proxy 1 extra\n', 'proxy 1\nsecond line\n']) {
      const f = fixture()
      const proxySidecar = join(dirname(f.auth), '.https-proxy')
      writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
      chmodSync(proxySidecar, 0o600)
      mkdirSync(join(f.dir, 'egress-state'), { mode: 0o700 })
      writeFileSync(join(f.dir, 'egress-state', 'route.state'), stateBody, { mode: 0o600 })
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 2, stateBody)
      assert.match(result.stderr, /Cursor egress state/, stateBody)
      assert.equal(existsSync(join(f.capture, 'child-routes')), false, stateBody)
    }
  })

  test('post-drain target failure preserves the old route and never overlaps IPs', async () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const first = spawn(f.wrapper, ['--', 'long direct'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_SLEEP: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Opening child-routes precedes printf; ready follows the write and TERM trap.
    for (let i = 0; i < 100 && !existsSync(join(f.capture, 'ready')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(existsSync(join(f.capture, 'ready')), 'first CLI did not become ready')
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')

    const second = spawn(f.wrapper, ['--', 'switch attempt'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OC_CURSOR_TEST_DIRECT_MODE: 'fail',
        OC_CURSOR_TEST_PROXY_MODE: 'fail-after-one',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let secondStderr = ''
    second.stderr?.on('data', (chunk) => (secondStderr += String(chunk)))
    const secondExit = new Promise<number | null>((resolve) =>
      second.once('exit', (code) => resolve(code)),
    )
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')
    first.kill('SIGTERM')
    await new Promise<void>((resolve) => first.once('exit', () => resolve()))
    const secondStatus = await secondExit
    assert.equal(secondStatus, 2, secondStderr)
    assert.match(secondStderr, /failed post-drain validation/)
    assert.equal(readFileSync(join(f.dir, 'egress-state', 'route.state'), 'utf8'), 'direct 0\n')
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')
  })

  test('same-route invocations overlap safely under shared route locks', async () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const first = spawn(f.wrapper, ['--', 'long direct'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_SLEEP: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (let i = 0; i < 100 && !existsSync(join(f.capture, 'child-routes')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')

    const second = spawnSync(f.wrapper, ['--', 'second direct'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
      timeout: 2_000,
    })
    assert.equal(second.status, 0, second.stderr)
    assert.equal(first.exitCode, null)
    assert.deepEqual(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim().split('\n'), [
      'direct',
      'direct',
    ])
    first.kill('SIGTERM')
    await new Promise<void>((resolve) => first.once('exit', () => resolve()))
  })

  test('admission contention consumes one absolute selection deadline and never probes', async () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const first = spawn(f.wrapper, ['--', 'slow selector'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_PROBE_SLEEP: '5' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const firstExit = new Promise<void>((resolve) => first.once('exit', () => resolve()))
    for (let i = 0; i < 100 && !existsSync(join(f.capture, 'direct-probe-count')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '1')

    const shortWrapper = join(f.dir, 'oc-cursor-short-budget')
    // oc-cursor.sh computes selection deadline with integer `date +%s`; a 1s
    // budget can expire before reaching `flock` when started near a second
    // rollover. Using a 2s budget guarantees at least 1s remains for admission
    // contention while still staying well below first's 5s probe sleep.
    writeFileSync(
      shortWrapper,
      readFileSync(f.wrapper, 'utf8').replace('cursor_select_budget=45', 'cursor_select_budget=2'),
      { mode: 0o755 },
    )
    chmodSync(shortWrapper, 0o755)
    const started = Date.now()
    const blocked = spawnSync(shortWrapper, ['--', 'must not start'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
      timeout: 4_500,
    })
    const elapsed = Date.now() - started
    assert.equal(blocked.status, 2, blocked.stderr)
    assert.match(blocked.stderr, /admission deadline exceeded/)
    assert.ok(elapsed < 3_500, `selector exceeded bounded deadline: ${elapsed}ms`)
    assert.equal(readFileSync(join(f.capture, 'direct-probe-count'), 'utf8').trim(), '1')
    await firstExit
  })

  test('CLI execution failure does not change the direct route or probe the backup', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const result = spawnSync(f.wrapper, ['--', 'business failure'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_FAIL_ON_KEY: 'crsr_dummy' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.equal(readFileSync(join(f.dir, 'egress-state', 'route.state'), 'utf8'), 'direct 0\n')
    assert.equal(readFileSync(join(f.capture, 'child-routes'), 'utf8').trim(), 'direct')
    assert.equal(existsSync(join(f.capture, 'proxy-probe-count')), false)
  })

  test('Cursor and detached descendants cannot retain or unlock the route FD', () => {
    const f = fixture()
    const proxySidecar = join(dirname(f.auth), '.https-proxy')
    writeFileSync(proxySidecar, 'http://172.31.0.1:18992\n', { mode: 0o600 })
    chmodSync(proxySidecar, 0o600)
    const first = spawnSync(f.wrapper, ['--', 'spawn detached'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_DETACHED_LOCK: '1' },
      encoding: 'utf8',
    })
    assert.equal(first.status, 0, first.stderr)
    assert.equal(existsSync(join(f.capture, 'cli-fd8-leaked')), false)
    assert.equal(existsSync(join(f.capture, 'descendant-fd8-leaked')), false)

    const shortWrapper = join(f.dir, 'oc-cursor-short-drain')
    writeFileSync(
      shortWrapper,
      readFileSync(f.wrapper, 'utf8').replace('cursor_select_budget=45', 'cursor_select_budget=2'),
      { mode: 0o755 },
    )
    chmodSync(shortWrapper, 0o755)
    const switched = spawnSync(shortWrapper, ['--', 'switch while detached lives'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_DIRECT_MODE: 'fail' },
      encoding: 'utf8',
      timeout: 3_000,
    })
    assert.equal(switched.status, 0, switched.stderr)
    assert.match(readFileSync(join(f.dir, 'egress-state', 'route.state'), 'utf8'), /^proxy \d+\n$/)
    const detachedPid = Number(readFileSync(join(f.capture, 'detached-pid'), 'utf8').trim())
    if (Number.isInteger(detachedPid) && detachedPid > 1) {
      try {
        process.kill(detachedPid, 'SIGTERM')
      } catch {}
    }
  })

  test('fails closed on an unsafe Cursor proxy sidecar', () => {
    const cases = [
      ['credentialed', 'http://user:pass@172.31.0.1:18992\n', 0o600],
      ['non-http', 'socks5://172.31.0.1:18992\n', 0o600],
      ['world-readable', 'http://172.31.0.1:18992\n', 0o644],
      ['missing-port', 'http://172.31.0.1\n', 0o600],
    ] as const
    for (const [label, value, mode] of cases) {
      const f = fixture()
      const proxySidecar = join(dirname(f.auth), '.https-proxy')
      writeFileSync(proxySidecar, value, { mode })
      chmodSync(proxySidecar, mode)
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 2, label)
      assert.match(result.stderr, /Cursor HTTPS proxy/, label)
      assert.equal(existsSync(join(f.capture, 'env')), false, label)
    }
  })

  test('copies one validated adapter MCP config, approves it, and unsets the source env', () => {
    const f = fixture()
    const config = join(f.dir, 'adapter-mcp.json')
    const sentinel = join(f.dir, 'source-parent-sentinel')
    const body = '{"mcpServers":{"openclaude-memory":{"command":"npx"}}}\n'
    writeFileSync(config, body, { mode: 0o600 })
    chmodSync(config, 0o600)
    writeFileSync(sentinel, 'keep')

    const result = spawnSync(f.wrapper, ['--', 'use platform skill'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_CURSOR_MCP_CONFIG: config },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.ok(argv.includes('--approve-mcps'))
    assert.equal(readFileSync(join(f.capture, 'mcp.json'), 'utf8'), body)
    assert.equal(readFileSync(join(f.capture, 'mcp-env'), 'utf8').trim(), 'unset')
    assert.equal(statSync(config).mode & 0o777, 0o600)
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
  })

  test('rejects relative, symlinked, loose-mode, and foreign-owned MCP configs', () => {
    const f = fixture()
    const valid = join(f.dir, 'valid-mcp.json')
    const symlink = join(f.dir, 'symlink-mcp.json')
    const loose = join(f.dir, 'loose-mcp.json')
    writeFileSync(valid, '{}\n', { mode: 0o600 })
    symlinkSync(valid, symlink)
    writeFileSync(loose, '{}\n', { mode: 0o640 })
    chmodSync(loose, 0o640)

    const cases: Array<[string, RegExp]> = [
      ['relative-mcp.json', /must be absolute/],
      [symlink, /must not be a symlink/],
      [loose, /mode must be 0600/],
    ]
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const foreign = join(f.dir, 'foreign-mcp.json')
      writeFileSync(foreign, '{}\n', { mode: 0o600 })
      chownSync(foreign, 65534, 65534)
      cases.push([foreign, /owner is invalid/])
    }
    for (const [config, message] of cases) {
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_MCP_CONFIG: config },
        encoding: 'utf8',
      })
      assert.equal(result.status, 2, config)
      assert.match(result.stderr, message)
    }
    assert.equal(existsSync(valid), true)
  })

  test('fails closed without a mount and rejects caller-controlled auth or endpoint flags', () => {
    const f = fixture()
    rmSync(f.auth)
    const missing = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /not enabled for this account/)

    writeFileSync(f.auth, 'crsr_dummy\n', { mode: 0o600 })
    for (const args of [
      ['--api-key', 'attacker', '--', 'hello'],
      ['--endpoint=https://example.invalid', '--', 'hello'],
      ['--header', 'X-Test: value', '--', 'hello'],
      ['--output-format', 'text', '--', 'hello'],
      ['--resume', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '--', 'hello'],
      ['--continue', '--', 'hello'],
    ]) {
      const blocked = spawnSync(f.wrapper, args, {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(blocked.status, 2, args.join(' '))
      assert.match(blocked.stderr, /managed by OpenClaude/)
    }
  })

  test('rejects models outside the pinned official allowlist', () => {
    const f = fixture()
    for (const model of ['gpt-5.6-sol-medium', 'gpt-5.3-codex', 'composer-2.5-fast --force']) {
      const result = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 2)
      assert.match(result.stderr, /model is not allowlisted/)
    }
  })

  test('accepts the Cursor Grok 4.7 upstream ids and rejects unlisted siblings', () => {
    const f = fixture()
    for (const model of [
      'grok-4.7-low',
      'grok-4.7-high',
      'grok-4.7-xhigh-fast',
    ]) {
      const result = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
    }
    for (const model of ['grok-4.7', 'grok-4.7-max', 'cursor-grok-4.7-high']) {
      const blocked = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(blocked.status, 2, model)
      assert.match(blocked.stderr, /model is not allowlisted/)
    }
  })

  test('accepts the Cursor Grok 4.6 High Fast upstream id', () => {
    const f = fixture()
    const result = spawnSync(f.wrapper, ['--model', 'cursor-grok-4.6-high-fast', '--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8')
    assert.match(argv, /--model\ncursor-grok-4.6-high-fast\n/)
  })

  test('accepts the Fable 5.1 thinking upstream ids', () => {
    const f = fixture()
    for (const model of [
      'claude-fable-5-1-thinking-low',
      'claude-fable-5-1-thinking-high',
      'claude-fable-5-1-thinking-max',
    ]) {
      const result = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
    }
    // Non-thinking Fable 5.1 CLI variants stay outside the pinned allowlist.
    const blocked = spawnSync(f.wrapper, ['--model', 'claude-fable-5-1-high', '--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(blocked.status, 2)
    assert.match(blocked.stderr, /model is not allowlisted/)
  })

  test('accepts the Gemini 3.8 Flash upstream ids and rejects unlisted siblings', () => {
    const f = fixture()
    for (const model of [
      'gemini-3.8-flash-low',
      'gemini-3.8-flash-medium',
      'gemini-3.8-flash-high',
    ]) {
      const result = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
    }
    // Only catalogued Gemini ids are allowlisted: no 3.8 Fast/xhigh twins,
    // and no unprobed generations (3.7). 3.1 Pro is a separate Sand family.
    for (const model of [
      'gemini-3.8-flash-high-fast',
      'gemini-3.8-flash-xhigh',
      'gemini-3.7-flash-high',
    ]) {
      const blocked = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(blocked.status, 2, model)
      assert.match(blocked.stderr, /model is not allowlisted/)
    }
  })

  test('accepts every declared Box Claude upstream model before a turn starts', () => {
    const f = fixture()
    const boxModels = CURSOR_ENGINE_MODELS.filter((model) => model.id.startsWith('box-claude-'))
    assert.ok(boxModels.length > 0)
    for (const model of boxModels) {
      assert.ok(model.upstreamModel)
      const result = spawnSync(f.wrapper, ['--model', model.upstreamModel, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, `${model.id} -> ${model.upstreamModel}: ${result.stderr}`)
    }
  })

  test('accepts Sand-probed Haiku 4.5, Gemini 3.1 Pro and GPT-5.6 Luna ids', () => {
    const f = fixture()
    for (const model of [
      'claude-haiku-4-5',
      'claude-haiku-5-5',
      'claude-opus-5-5',
      'claude-sonnet-5',
      'gemini-3.1-pro',
      'gpt-5.6-luna-low',
      'gpt-5.6-luna-high-fast',
      'gpt-5.6-luna-max',
    ]) {
      const result = spawnSync(f.wrapper, ['--model', model, '--', 'hello'], {
        cwd: f.dir,
        env: f.env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, `${model}: ${result.stderr}`)
    }
    const blocked = spawnSync(f.wrapper, ['--model', 'gpt-5.6-luna-none', '--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(blocked.status, 2)
    assert.match(blocked.stderr, /model is not allowlisted/)
  })

  test('does not assume an undocumented Cursor API-key prefix', () => {
    const f = fixture()
    const key = 'cursor-key.with-punctuation=='
    writeFileSync(f.auth, `${key}\n`, { mode: 0o600 })
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )
  })

  test('ignores user-writable PATH shims for every security-sensitive executable', () => {
    const f = fixture()
    for (const name of [
      'kill',
      'readlink',
      'dirname',
      'sudo',
      'cat',
      'ls',
      'mktemp',
      'rm',
      'setsid',
      'stat',
      'id',
      'mkdir',
      'cp',
      'chmod',
      'date',
      'ln',
    ]) {
      const marker = join(f.capture, `path-hijack-${name}`)
      const shim = join(f.dir, 'bin', name)
      writeFileSync(shim, `#!/bin/sh\nprintf invoked > ${marker}\nexit 97\n`, { mode: 0o755 })
      chmodSync(shim, 0o755)
    }
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    for (const name of [
      'kill',
      'readlink',
      'dirname',
      'sudo',
      'cat',
      'ls',
      'mktemp',
      'rm',
      'setsid',
      'stat',
      'id',
      'mkdir',
      'cp',
      'chmod',
      'date',
      'ln',
    ]) {
      assert.equal(
        spawnSync('test', ['!', '-e', join(f.capture, `path-hijack-${name}`)]).status,
        0,
        `${name} must not resolve through user PATH`,
      )
    }
  })

  test(
    'Stop terminates the Cursor process group and removes auth state',
    { timeout: 5_000 },
    async () => {
      const f = fixture()
      const child = spawn(f.wrapper, ['--', 'long task'], {
        cwd: f.dir,
        env: { ...f.env, OC_CURSOR_TEST_SLEEP: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const homeFile = join(f.capture, 'home')
      // Startup output precedes trap installation; Stop waits for the trap itself.
      const readyFile = join(f.capture, 'ready')
      for (let i = 0; i < 40; i += 1) {
        if (existsSync(readyFile)) break
        await new Promise((resolveReady) => setTimeout(resolveReady, 50))
      }
      assert.ok(existsSync(readyFile), 'fake CLI did not install its TERM trap')
      assert.equal(spawnSync('test', ['-f', homeFile]).status, 0, 'fake CLI did not start')
      child.kill('SIGTERM')
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })),
      )
      assert.ok(result.code === 143 || result.signal === 'SIGTERM')
      assert.equal(readFileSync(join(f.capture, 'term'), 'utf8'), 'term')
      const ephemeralHome = readFileSync(homeFile, 'utf8').trim()
      assert.equal(spawnSync('test', ['!', '-e', ephemeralHome]).status, 0)
    },
  )

  test('normal completion terminates lingering tool children that inherited the key', () => {
    const f = fixture()
    const result = spawnSync(f.wrapper, ['--', 'spawn and return'], {
      cwd: f.dir,
      env: { ...f.env, OC_CURSOR_TEST_ORPHAN: '1' },
      encoding: 'utf8',
      timeout: 5_000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'orphan-term'), 'utf8'), 'term')
    const ephemeralHome = readFileSync(join(f.capture, 'home'), 'utf8').trim()
    assert.equal(spawnSync('test', ['!', '-e', ephemeralHome]).status, 0)
  })

  test('single-key accounts keep the legacy path with no rotation stderr', () => {
    const f = fixture()
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /credential slot/)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8'), 'crsr_dummy\n')
  })

  test('prefers the primary slot every turn while it succeeds and never writes rotation state', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_second\n', { mode: 0o600 })
    const rotation = join(f.dir, 'rotation')
    const env = { ...f.env, OC_CURSOR_KEY_ROTATION_FILE: rotation }
    for (let turn = 0; turn < 3; turn += 1) {
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env,
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(readFileSync(join(f.capture, 'key'), 'utf8'), 'crsr_dummy\n')
      assert.match(result.stderr, /credential slot 1\/2/)
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /crsr_dummy|crsr_second/)
    }
    assert.equal(existsSync(rotation), false)
  })

  test('a failing primary fails over to the backup and is probed again after the cooldown', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_second\n', { mode: 0o600 })
    const rotation = join(f.dir, 'rotation')
    const env = {
      ...f.env,
      OC_CURSOR_KEY_ROTATION_FILE: rotation,
      OC_CURSOR_TEST_FAIL_ON_KEY: 'crsr_dummy',
    }

    // Primary fails: non-zero exit, failover armed with a future expiry.
    const first = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(first.status, 1, first.stderr)
    assert.match(first.stderr, /credential slot 1\/2/)
    assert.doesNotMatch(`${first.stdout}${first.stderr}`, /crsr_dummy|crsr_second/)
    const armed = readFileSync(rotation, 'utf8').trim().split(' ')
    assert.equal(armed[0], '1')
    assert.ok(Number(armed[1]) > Math.floor(Date.now() / 1000))

    // Cooldown still active: the backup serves and the state is untouched.
    const second = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stderr, /credential slot 2\/2/)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8'), 'crsr_second\n')
    assert.equal(readFileSync(rotation, 'utf8').trim(), armed.join(' '))

    // Cooldown elapsed: the primary is probed again and re-armed on failure.
    writeFileSync(rotation, `1 1\n`)
    const third = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(third.status, 1, third.stderr)
    assert.match(third.stderr, /credential slot 1\/2/)
    assert.match(readFileSync(rotation, 'utf8').trim(), /^1 \d+$/)
  })

  test('ignores non-canonical extra names and keeps one effective slot', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    for (const name of [
      'api-key.1',
      'api-key.02',
      'api-key.0',
      'api-key.foo',
      'api-key.txt',
      'api-key.3.bak',
      'staging.tmp',
    ]) {
      writeFileSync(join(authDir, name), 'crsr_junk\n', { mode: 0o600 })
    }
    const rotation = join(f.dir, 'rotation')
    for (let turn = 0; turn < 2; turn += 1) {
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env: { ...f.env, OC_CURSOR_KEY_ROTATION_FILE: rotation },
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stderr, /credential slot/)
      assert.equal(readFileSync(join(f.capture, 'key'), 'utf8'), 'crsr_dummy\n')
    }
    assert.equal(existsSync(rotation), false)
  })

  test('a malformed failover slot fails its own turn and the pool self-heals', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_bad\ncrsr_second\n', { mode: 0o600 })
    const rotation = join(f.dir, 'rotation')
    const env = { ...f.env, OC_CURSOR_KEY_ROTATION_FILE: rotation }

    // Arm the failover with a live cooldown, as a primary failure would.
    writeFileSync(rotation, `1 ${Math.floor(Date.now() / 1000) + 3600}\n`)

    const first = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(first.status, 2)
    assert.match(first.stderr, /Cursor credential is malformed/)
    assert.doesNotMatch(first.stderr, /crsr_bad|crsr_second/)
    // The dead slot is skipped: wraparound back to the primary under cooldown.
    assert.match(readFileSync(rotation, 'utf8').trim(), /^0 \d+$/)

    const second = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(second.status, 0, second.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8'), 'crsr_dummy\n')
  })

  test('resumes via env, links durable chats, and keeps the store after HOME is removed', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'oc-home')
    mkdirSync(ocHome, { mode: 0o700 })
    const resumeId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OPENCLAUDE_HOME: ocHome,
        OPENCLAUDE_CURSOR_RESUME_ID: resumeId,
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    const sep = argv.indexOf('--')
    const resumeAt = argv.indexOf('--resume')
    assert.ok(resumeAt >= 0, argv.join(' '))
    assert.ok(sep > resumeAt, argv.join(' '))
    assert.equal(argv[resumeAt + 1], resumeId)
    assert.ok(argv.includes('--output-format'))
    assert.ok(argv.includes('stream-json'))
    assert.ok(argv.indexOf('--output-format') < sep)
    assert.ok(argv.indexOf('stream-json') < sep)
    assert.equal(readFileSync(join(f.capture, 'chats-link'), 'utf8').trim(), join(ocHome, 'cursor-chats'))
    assert.equal(statSync(join(ocHome, 'cursor-chats')).isDirectory(), true)
    assert.equal(statSync(join(ocHome, 'cursor-chats')).isSymbolicLink(), false)
    const ephemeralHome = readFileSync(join(f.capture, 'home'), 'utf8').trim()
    assert.ok(ephemeralHome.startsWith('/tmp/openclaude-cursor.'))
    assert.equal(spawnSync('test', ['!', '-e', ephemeralHome]).status, 0)
    assert.equal(existsSync(join(ocHome, 'cursor-chats')), true)
    assert.equal(readFileSync(join(f.capture, 'resume-env'), 'utf8').trim(), 'unset')
  })

  test('rejects a malformed Cursor resume id without invoking the CLI', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'oc-home')
    mkdirSync(ocHome, { mode: 0o700 })
    const pwned = join(f.dir, 'pwned')
    for (const bad of ['not-a-uuid', `$(touch ${pwned})`]) {
      const result = spawnSync(f.wrapper, ['--', 'hello'], {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_HOME: ocHome,
          OPENCLAUDE_CURSOR_RESUME_ID: bad,
        },
        encoding: 'utf8',
      })
      assert.notEqual(result.status, 0, bad)
      assert.match(result.stderr, /invalid Cursor resume id/)
      assert.equal(existsSync(join(f.capture, 'home')), false, `CLI invoked for ${bad}`)
      assert.equal(existsSync(pwned), false)
    }
  })

  test('refuses to resume when OPENCLAUDE_HOME is unset', () => {
    const f = fixture()
    const env: NodeJS.ProcessEnv = {
      ...f.env,
      OPENCLAUDE_CURSOR_RESUME_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    }
    delete env.OPENCLAUDE_HOME
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Cursor resume requires durable chats directory/)
    assert.equal(existsSync(join(f.capture, 'home')), false)
  })

  test('Other Models skip cursor_only and emit the full-pool slot_result', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_second\n', { mode: 0o600 })
    writeFileSync(
      join(authDir, '.quota-class'),
      '# quota-class v1\napi-key cursor_only\napi-key.2 unknown\n',
      { mode: 0o600 },
    )
    const result = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello world'],
      { cwd: f.dir, env: f.env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8').trim(), 'crsr_second')
    assert.match(result.stderr, /slot_result 2 ok/)
    assert.match(readFileSync(join(f.capture, 'argv'), 'utf8'), /hello world/)
  })

  test('Cursor Models still use a cursor_only primary', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_second\n', { mode: 0o600 })
    writeFileSync(
      join(authDir, '.quota-class'),
      '# quota-class v1\napi-key cursor_only\napi-key.2 unknown\n',
      { mode: 0o600 },
    )
    const result = spawnSync(f.wrapper, ['--model', 'cursor-grok-4.6-high', '--', 'hello'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8').trim(), 'crsr_dummy')
    assert.match(result.stderr, /slot_result 1 ok/)
  })


  test('Sand-enabled concrete models scope Sand inside the patched CLI without argv/global header hooks', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(
      join(authDir, '.sand-mode'),
      '# sand-mode v1\napi-key 1\n',
      { mode: 0o600 },
    )
    const result = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello sand opus'],
      { cwd: f.dir, env: f.env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.equal(argv.includes('-H'), false, 'native AgentService argv must not include a Sand header')
    assert.doesNotMatch(
      readFileSync(join(f.capture, 'env'), 'utf8'),
      /^NODE_OPTIONS=.*sand-hook\.cjs$/m,
      'the wrapper must not force Sand onto endpoint discovery/control requests',
    )
    assert.doesNotMatch(readFileSync(sourceWrapper, 'utf8'), /Headers\.prototype/)
    assert.match(
      readFileSync(join(f.capture, 'env'), 'utf8'),
      /^OPENCLAUDE_CURSOR_SAND_MODE=1$/m,
    )
    assert.match(
      readFileSync(join(f.capture, 'env'), 'utf8'),
      /^OPENCLAUDE_CURSOR_SAND_CLIENT_VERSION=0\.30\.0$/m,
    )
  })

  test('metadata selection and a pinned native launch use the same account-pool Sand slot', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    const rotationFile = join(f.dir, 'selection-rotation')
    writeFileSync(join(authDir, 'api-key.2'), 'crsr_second\n', { mode: 0o600 })
    writeFileSync(join(authDir, '.sand-mode'), '# sand-mode v1\napi-key 0\napi-key.2 1\n', { mode: 0o600 })
    writeFileSync(rotationFile, `1 ${Math.floor(Date.now() / 1000) + 300}\n`, { mode: 0o600 })
    const selected = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select__'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECT_ONLY: '1',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(selected.status, 0, selected.stderr)
    assert.match(selected.stdout, /^oc-cursor: selected_slot 2 api-key\.2 sand legacy 0 0000000000000000 api_key -$/m)

    const launched = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'pinned launch'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECTED_KEY: 'api-key.2',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(launched.status, 0, launched.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8').trim(), 'crsr_second')
    assert.match(launched.stderr, /slot_result 2 ok/)
    // Match the argv *token* like the sibling asserts do: a raw substring test
    // fires whenever the mkdtemp workspace suffix happens to start with `H`
    // (`--workspace .../oc-cursor-wrapper-test-Hxxxx`), a ~1/62 CI flake.
    assert.equal(
      readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n').includes('-H'),
      false,
      'pinned native launch argv must not include a Sand header',
    )
    assert.match(readFileSync(join(f.capture, 'env'), 'utf8'), /^OPENCLAUDE_CURSOR_SAND_MODE=1$/m)
    assert.doesNotMatch(readFileSync(join(f.capture, 'env'), 'utf8'), /^OPENCLAUDE_CURSOR_SELECTED_KEY=/m)
  })

  test('a session slot reports its kind and machine id on selection and refuses native launch', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    const rotationFile = join(f.dir, 'session-rotation')
    const machineId = 'abcdefghijklmnopqrstuvwxyz'
    const sessionToken = `${'e'.repeat(20)}.${'p'.repeat(40)}.${'s'.repeat(40)}`
    writeFileSync(join(authDir, 'api-key.2'), `${sessionToken}\n`, { mode: 0o600 })
    writeFileSync(join(authDir, '.sand-mode'), '# sand-mode v1\napi-key 0\napi-key.2 1\n', { mode: 0o600 })
    writeFileSync(
      join(authDir, '.credential-kind'),
      `# credential-kind v1\napi-key api_key -\napi-key.2 session ${machineId}\n`,
      { mode: 0o600 },
    )
    writeFileSync(rotationFile, `1 ${Math.floor(Date.now() / 1000) + 300}\n`, { mode: 0o600 })
    const selected = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select_session__'],
      {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: rotationFile },
        encoding: 'utf8',
      },
    )
    assert.equal(selected.status, 0, selected.stderr)
    assert.match(
      selected.stdout,
      new RegExp(`^oc-cursor: selected_slot 2 api-key\\.2 sand legacy 0 0000000000000000 session ${machineId}$`, 'm'),
    )
    assert.doesNotMatch(selected.stdout, /ppppp/, 'selection must never print the credential')

    const launched = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'must not launch'],
      {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_SELECTED_KEY: 'api-key.2', OC_CURSOR_KEY_ROTATION_FILE: rotationFile },
        encoding: 'utf8',
      },
    )
    assert.notEqual(launched.status, 0)
    assert.match(launched.stderr, /Sand-only/)
    assert.equal(existsSync(join(f.capture, 'key')), false, 'session token must never reach the native CLI')
  })

  test('a session slot whose .sand-mode says native fails closed', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, '.sand-mode'), '# sand-mode v1\napi-key 0\n', { mode: 0o600 })
    writeFileSync(
      join(authDir, '.credential-kind'),
      '# credential-kind v1\napi-key session abcdefghijklmnopqrstuvwxyz\n',
      { mode: 0o600 },
    )
    const selected = spawnSync(f.wrapper, ['--model', 'claude-opus-5-thinking-high', '--', '__select__'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1' },
      encoding: 'utf8',
    })
    assert.notEqual(selected.status, 0)
    assert.match(selected.stderr, /credential sidecars disagree/)
  })

  test('Cursor Auto remains native even when the selected key has Sand enabled', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(join(authDir, '.sand-mode'), '# sand-mode v1\napi-key 1\n', { mode: 0o600 })
    const result = spawnSync(f.wrapper, ['--', 'auto prompt'], {
      cwd: f.dir,
      env: f.env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(join(f.capture, 'env'), 'utf8'), /^OPENCLAUDE_CURSOR_SAND_MODE=0$/m)
  })

  test('ten-key selection stays numeric and resolves billing to the tenth account', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    const rotationFile = join(f.dir, 'ten-key-rotation')
    const sidecar = ['# sand-mode v1', 'api-key 0']
    for (let suffix = 2; suffix <= 10; suffix += 1) {
      writeFileSync(join(authDir, `api-key.${suffix}`), `crsr_key_${suffix}\n`, { mode: 0o600 })
      sidecar.push(`api-key.${suffix} ${suffix === 10 ? 1 : 0}`)
    }
    writeFileSync(join(authDir, '.sand-mode'), `${sidecar.join('\n')}\n`, { mode: 0o600 })
    writeFileSync(rotationFile, `9 ${Math.floor(Date.now() / 1000) + 300}\n`, { mode: 0o600 })
    const selected = spawnSync(
      f.wrapper,
      ['--model', 'cursor-grok-4.6-high', '--', '__select_tenth__'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECT_ONLY: '1',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(selected.status, 0, selected.stderr)
    const matched = /selected_slot (\d+) (\S+) sand/.exec(selected.stdout)
    assert.ok(matched)
    assert.equal(Number(matched[1]), 10)
    assert.equal(matched[2], 'api-key.10')
    const rows = Array.from({ length: 10 }, (_, index) => ({ id: BigInt(index + 1) }))
    assert.equal(
      uniqueCursorAccountIdFromSlotResults(rows, [{ slot: Number(matched[1]), result: 'ok' }]),
      10n,
    )
  })

  test('an immutable generation keeps a bound Sand account stable after pool compaction', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    const generations = join(authDir, '.pool-generations')
    const gen1 = 'gen-111111111111111111111111'
    const gen2 = 'gen-222222222222222222222222'
    const keyA = 'crsr_alpha'
    const keyB = 'crsr_bravo'
    const keyC = 'crsr_charlie'
    const fp = (key: string): string => createHash('sha256').update(`${key}\n`).digest('hex').slice(0, 16)
    const writeGeneration = (
      generation: string,
      slots: Array<{
        name: string; key: string; account: string; sand: boolean;
        quota?: 'unknown' | 'other_ok' | 'cursor_only';
      }>,
    ): void => {
      const dir = join(generations, generation)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, '.quota-class'), `# quota-class v1\n${slots.map((s) => `${s.name} ${s.quota ?? 'unknown'}`).join('\n')}\n`, { mode: 0o600 })
      writeFileSync(join(dir, '.sand-mode'), `# sand-mode v1\n${slots.map((s) => `${s.name} ${s.sand ? 1 : 0}`).join('\n')}\n`, { mode: 0o600 })
      writeFileSync(
        join(dir, '.slot-identities'),
        `# cursor-pool-identity v1 ${generation}\n${slots.map((s) => `${s.name} ${s.account} ${fp(s.key)} ${s.sand ? 1 : 0}`).join('\n')}\n`,
        { mode: 0o600 },
      )
      for (const slot of slots) writeFileSync(join(dir, slot.name), `${slot.key}\n`, { mode: 0o600 })
    }
    writeGeneration(gen1, [
      { name: 'api-key', key: keyA, account: '1', sand: false },
      { name: 'api-key.2', key: keyB, account: '2', sand: true },
    ])
    writeGeneration(gen2, [
      { name: 'api-key', key: keyB, account: '2', sand: true },
      { name: 'api-key.2', key: keyC, account: '3', sand: false },
    ])
    const rotationFile = join(f.dir, 'generation-rotation')
    writeFileSync(rotationFile, `1 ${Math.floor(Date.now() / 1000) + 300}\n`, { mode: 0o600 })
    writeFileSync(join(authDir, '.pool-active'), `${gen1}\n`, { mode: 0o600 })
    const selected = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select_generation__'],
      {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: rotationFile },
        encoding: 'utf8',
      },
    )
    assert.equal(selected.status, 0, selected.stderr)
    assert.match(selected.stdout, new RegExp(`selected_slot 2 api-key\\.2 sand ${gen1} 2 ${fp(keyB)}`))

    writeFileSync(join(authDir, '.pool-active'), `${gen2}\n`, { mode: 0o600 })
    const launched = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'bound old generation'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECTED_KEY: 'api-key.2',
          OPENCLAUDE_CURSOR_POOL_GENERATION: gen1,
          OPENCLAUDE_CURSOR_ACCOUNT_ID: '2',
          OPENCLAUDE_CURSOR_KEY_FINGERPRINT: fp(keyB),
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(launched.status, 0, launched.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8').trim(), keyB)

    const recorded = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__record_old_failure__'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECTED_KEY: 'api-key.2',
          OPENCLAUDE_CURSOR_POOL_GENERATION: gen1,
          OPENCLAUDE_CURSOR_ACCOUNT_ID: '2',
          OPENCLAUDE_CURSOR_KEY_FINGERPRINT: fp(keyB),
          OPENCLAUDE_CURSOR_RECORD_RESULT: 'fail',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(recorded.status, 0, recorded.stderr)
    assert.match(readFileSync(rotationFile, 'utf8'), /^v2 2 other_models /)

    const afterFailure = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select_after_compaction__'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OPENCLAUDE_CURSOR_SELECT_ONLY: '1',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(afterFailure.status, 0, afterFailure.stderr)
    assert.match(afterFailure.stdout, new RegExp(`selected_slot 2 api-key\\.2 native ${gen2} 3 ${fp(keyC)}`))

    const gen3 = 'gen-333333333333333333333333'
    writeGeneration(gen3, [
      { name: 'api-key', key: keyA, account: '1', sand: true },
      { name: 'api-key.2', key: keyC, account: '3', sand: false },
    ])
    writeFileSync(join(authDir, '.pool-active'), `${gen3}\n`, { mode: 0o600 })
    const removedFailure = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select_removed_failure__'],
      {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: rotationFile },
        encoding: 'utf8',
      },
    )
    assert.equal(removedFailure.status, 0, removedFailure.stderr)
    assert.match(removedFailure.stdout, new RegExp(`selected_slot 2 api-key\\.2 native ${gen3} 3 ${fp(keyC)}`))

    const gen4 = 'gen-444444444444444444444444'
    writeGeneration(gen4, [
      { name: 'api-key', key: keyA, account: '1', sand: true },
      { name: 'api-key.2', key: keyB, account: '2', sand: false, quota: 'cursor_only' },
      { name: 'api-key.3', key: keyC, account: '3', sand: false },
    ])
    writeFileSync(join(authDir, '.pool-active'), `${gen4}\n`, { mode: 0o600 })
    const filteredFailure = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__select_filtered_failure__'],
      {
        cwd: f.dir,
        env: { ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: rotationFile },
        encoding: 'utf8',
      },
    )
    assert.equal(filteredFailure.status, 0, filteredFailure.stderr)
    assert.match(filteredFailure.stdout, new RegExp(`selected_slot 3 api-key\\.3 native ${gen4} 3 ${fp(keyC)}`))
  })

  test('an all-Sand generation assigns each user a sticky account by weighted first touch (0262)', () => {
    const f = fixture()
    // Supply the four input bytes to od only in this temporary wrapper. Keep
    // the real weight parsing, modulo, interval selection and persistence.
    const wrapper = readFileSync(f.wrapper, 'utf8')
    const entropy = join(f.capture, 'draw.bin')
    const randomInput = '/usr/bin/od -An -N4 -tu4 /dev/urandom'
    assert.ok(wrapper.includes(randomInput))
    writeFileSync(f.wrapper, wrapper.replace(randomInput, '/usr/bin/od -An -N4 -tu4 "$OC_CURSOR_TEST_CAPTURE/draw.bin"'))
    const draw = (value: number) => writeFileSync(entropy, new Uint32Array([value]))
    const authDir = dirname(f.auth)
    const gen = 'gen-555555555555555555555555'
    const dir = join(authDir, '.pool-generations', gen)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const fp = (key: string): string => createHash('sha256').update(`${key}\n`).digest('hex').slice(0, 16)
    const slots = [
      { name: 'api-key', key: 'sess_a', account: '11', weight: 1 },
      { name: 'api-key.2', key: 'sess_b', account: '12', weight: 10000 },
      { name: 'api-key.3', key: 'sess_c', account: '13', weight: 1 },
    ]
    writeFileSync(join(dir, '.sand-mode'), `# sand-mode v1\n${slots.map((s) => `${s.name} 1`).join('\n')}\n`, { mode: 0o600 })
    writeFileSync(join(dir, '.slot-weight'), `# slot-weight v1\n${slots.map((s) => `${s.name} ${s.weight}`).join('\n')}\n`, { mode: 0o600 })
    writeFileSync(
      join(dir, '.slot-identities'),
      `# cursor-pool-identity v1 ${gen}\n${slots.map((s) => `${s.name} ${s.account} ${fp(s.key)} 1`).join('\n')}\n`,
      { mode: 0o600 },
    )
    for (const s of slots) writeFileSync(join(dir, s.name), `${s.key}\n`, { mode: 0o600 })
    writeFileSync(join(authDir, '.pool-active'), `${gen}\n`, { mode: 0o600 })
    const rotationFile = join(f.dir, 'sticky-rotation')
    const stickyDir = join(f.dir, 'sticky')
    const select = (uid: string | undefined, model = 'claude-opus-5-thinking-high') => {
      const env: NodeJS.ProcessEnv = {
        ...f.env, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: rotationFile, OC_CURSOR_STICKY_DIR: stickyDir,
      }
      if (uid === undefined) delete env.OC_USER_ID
      else env.OC_USER_ID = uid
      const r = spawnSync(f.wrapper, ['--model', model, '--', '__select_sticky__'], { cwd: f.dir, env, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      const m = /selected_slot (\d+) (\S+) sand/.exec(r.stdout)
      assert.ok(m, r.stdout)
      return { slot: Number(m[1]), name: m[2], stderr: r.stderr }
    }

    // Weights 1 / 10000 / 1: both one-ticket tails are legitimate outcomes.
    draw(0)
    assert.equal(select('90').slot, 1)
    draw(10001)
    assert.equal(select('91').slot, 3)
    // Exercise both ends of account 12's interval and modulo wraparound.
    const uids = ['1', '2', '3', '4', '5', '6', '7', '8']
    for (const [index, uid] of uids.entries()) {
      draw(index * 10002 + (index % 2 === 0 ? 1 : 10000))
      const first = select(uid)
      assert.equal(first.slot, 2, `uid ${uid} first touch must follow the weight`)
      assert.match(first.stderr, /sticky Cursor account assigned \(weighted first touch\)/)
      assert.match(first.stderr, /credential slot 2\/3 \(sticky\)/)
      assert.equal(readFileSync(join(stickyDir, `user-${uid}`), 'utf8'), '12\n')
    }
    assert.equal(existsSync(rotationFile), false, 'successful selections never write rotation state')

    // Sticky beats weight: flip the weights, existing users do not move; a
    // brand-new user follows the new weights.
    writeFileSync(join(dir, '.slot-weight'), '# slot-weight v1\napi-key 10000\napi-key.2 1\napi-key.3 1\n', { mode: 0o600 })
    draw(9999)
    for (const uid of uids) {
      const again = select(uid)
      assert.equal(again.slot, 2, `uid ${uid} must stay on its sticky account`)
      assert.doesNotMatch(again.stderr, /weighted first touch/)
    }
    assert.equal(select('99').slot, 1, 'new user follows the new weights')
    assert.equal(readFileSync(join(stickyDir, 'user-99'), 'utf8'), '11\n')

    // Sticky file names the ACCOUNT, not the slot: renumbering keeps the binding.
    writeFileSync(join(stickyDir, 'user-7'), '13\n')
    assert.equal(select('7').slot, 3)
    // Junk / unknown account in the sticky file → redraw and overwrite.
    writeFileSync(join(stickyDir, 'user-8'), 'garbage\n')
    assert.equal(select('8').slot, 1)
    assert.equal(readFileSync(join(stickyDir, 'user-8'), 'utf8'), '11\n')

    // Without an owner uid the pool keeps the legacy primary-first policy.
    const anonymous = select(undefined)
    assert.equal(anonymous.slot, 1)
    assert.doesNotMatch(anonymous.stderr, /sticky/)
    assert.equal(select('not-a-uid').slot, 1)

    // A credential failure on the sticky account (12) moves that user to a
    // weighted redraw among the healthy accounts and re-pins there; the
    // cooldown expiring does not bounce the user back.
    const uid = '1'
    const recorded = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', '__record_sticky_failure__'],
      {
        cwd: f.dir,
        env: {
          ...f.env,
          OC_USER_ID: uid,
          OPENCLAUDE_CURSOR_SELECTED_KEY: 'api-key.2',
          OPENCLAUDE_CURSOR_POOL_GENERATION: gen,
          OPENCLAUDE_CURSOR_ACCOUNT_ID: '12',
          OPENCLAUDE_CURSOR_KEY_FINGERPRINT: fp('sess_b'),
          OPENCLAUDE_CURSOR_RECORD_RESULT: 'fail',
          OC_CURSOR_KEY_ROTATION_FILE: rotationFile,
          OC_CURSOR_STICKY_DIR: stickyDir,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(recorded.status, 0, recorded.stderr)
    assert.match(readFileSync(rotationFile, 'utf8'), /^v2 12 other_models /)
    const failedOver = select(uid)
    assert.equal(failedOver.slot, 1, 'weights 10000/1/1 minus cooled 12 → account 11')
    assert.equal(readFileSync(join(stickyDir, `user-${uid}`), 'utf8'), '11\n')
    // The cooldown is per model family: Cursor Models see 12 as healthy, but
    // the user is now pinned to 11 for every family.
    assert.equal(select(uid, 'cursor-grok-4.6-high').slot, 1)
    // Other users pinned to 12 are moved too while it cools (the cooldown is
    // container-wide), and stay where they land.
    const other = select('2')
    assert.equal(other.slot, 1)
    // Once account 12 cools, ticket 10000 belongs to 13, not 12.
    draw(10000)
    assert.equal(select('92').slot, 3)
    writeFileSync(rotationFile, 'v2 12 other_models 1\n')
    assert.equal(select(uid).slot, 1, 'cooldown elapsed: no bounce back')
    assert.equal(select('2').slot, 1)

    // No .slot-weight sidecar → uniform draw still works and pins.
    writeFileSync(f.wrapper, wrapper)
    rmSync(join(dir, '.slot-weight'))
    const fresh = select('123')
    assert.ok([1, 2, 3].includes(fresh.slot))
    assert.equal(select('123').slot, fresh.slot)
  })

  test('a mixed native/Sand pool keeps primary-first even with an owner uid', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    const gen = 'gen-666666666666666666666666'
    const dir = join(authDir, '.pool-generations', gen)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const fp = (key: string): string => createHash('sha256').update(`${key}\n`).digest('hex').slice(0, 16)
    writeFileSync(join(dir, '.sand-mode'), '# sand-mode v1\napi-key 0\napi-key.2 1\n', { mode: 0o600 })
    writeFileSync(
      join(dir, '.slot-identities'),
      `# cursor-pool-identity v1 ${gen}\napi-key 1 ${fp('crsr_a')} 0\napi-key.2 2 ${fp('sess_b')} 1\n`,
      { mode: 0o600 },
    )
    writeFileSync(join(dir, 'api-key'), 'crsr_a\n', { mode: 0o600 })
    writeFileSync(join(dir, 'api-key.2'), 'sess_b\n', { mode: 0o600 })
    writeFileSync(join(authDir, '.pool-active'), `${gen}\n`, { mode: 0o600 })
    for (const uid of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      const r = spawnSync(f.wrapper, ['--model', 'claude-opus-5-thinking-high', '--', '__select_mixed__'], {
        cwd: f.dir,
        env: { ...f.env, OC_USER_ID: uid, OPENCLAUDE_CURSOR_SELECT_ONLY: '1', OC_CURSOR_KEY_ROTATION_FILE: join(f.dir, 'mixed-rotation') },
        encoding: 'utf8',
      })
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stdout, new RegExp(`selected_slot 1 api-key native ${gen} 1 `))
      assert.doesNotMatch(r.stderr, /sticky/)
    }
  })

  test('Cursor Models (Grok 4.6) stay in native CLI mode and do NOT pass -H even when .sand-mode is enabled', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(
      join(authDir, '.sand-mode'),
      '# sand-mode v1\napi-key 1\n',
      { mode: 0o600 },
    )
    const result = spawnSync(
      f.wrapper,
      ['--model', 'cursor-grok-4.6-high', '--', 'hello grok native'],
      { cwd: f.dir, env: f.env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.equal(argv.includes('-H'), false, 'Cursor Models must not include -H flag')
  })

  test('does not pass -H x-cursor-client-type: sand when .sand-mode is 0 or missing', () => {
    const f = fixture()
    const authDir = dirname(f.auth)
    writeFileSync(
      join(authDir, '.sand-mode'),
      '# sand-mode v1\napi-key 0\n',
      { mode: 0o600 },
    )
    const result = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello normal'],
      { cwd: f.dir, env: f.env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    const argv = readFileSync(join(f.capture, 'argv'), 'utf8').trim().split('\n')
    assert.equal(argv.includes('-H'), false, 'argv must not include -H flag')
  })

  test('Other Models periodically recheck an all-cursor_only pool and recover on success', () => {
    const f = fixture()
    const recheckFile = join(f.dir, 'other-models-recheck')
    writeFileSync(
      join(dirname(f.auth), '.quota-class'),
      '# quota-class v1\napi-key cursor_only\n',
      { mode: 0o600 },
    )
    const result = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello'],
      {
        cwd: f.dir,
        env: { ...f.env, OC_CURSOR_OTHER_MODELS_RECHECK_FILE: recheckFile },
        encoding: 'utf8',
      },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'key'), 'utf8').trim(), 'crsr_dummy')
    assert.match(result.stderr, /slot_result 1 ok/)
    assert.equal(existsSync(recheckFile), false)
  })

  test('a failed all-cursor_only recheck is throttled, then retried after expiry', () => {
    const f = fixture()
    const recheckFile = join(f.dir, 'other-models-recheck')
    const captureKey = join(f.capture, 'key')
    writeFileSync(
      join(dirname(f.auth), '.quota-class'),
      '# quota-class v1\napi-key cursor_only\n',
      { mode: 0o600 },
    )
    const env = {
      ...f.env,
      OC_CURSOR_OTHER_MODELS_RECHECK_FILE: recheckFile,
      OC_CURSOR_TEST_FAIL_ON_KEY: 'crsr_dummy',
    }

    const first = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello'],
      { cwd: f.dir, env, encoding: 'utf8' },
    )
    assert.equal(first.status, 1)
    assert.match(first.stderr, /slot_result 1 fail/)
    assert.match(readFileSync(recheckFile, 'utf8'), /^\d+\n$/)

    rmSync(captureKey, { force: true })
    const throttled = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello'],
      { cwd: f.dir, env, encoding: 'utf8' },
    )
    assert.equal(throttled.status, 2)
    assert.match(throttled.stderr, /other-models quota unavailable/)
    assert.equal(existsSync(captureKey), false)

    writeFileSync(recheckFile, '0\n', { mode: 0o600 })
    const recovered = spawnSync(
      f.wrapper,
      ['--model', 'claude-opus-5-thinking-high', '--', 'hello'],
      {
        cwd: f.dir,
        env: { ...f.env, OC_CURSOR_OTHER_MODELS_RECHECK_FILE: recheckFile },
        encoding: 'utf8',
      },
    )
    assert.equal(recovered.status, 0, recovered.stderr)
    assert.match(recovered.stderr, /slot_result 1 ok/)
    assert.equal(existsSync(recheckFile), false)
  })
})

// ── 冷启动诊断门(OPENCLAUDE_CURSOR_AGENT_DEBUG,INC-20260824)────────────────

describe('oc-cursor debug gate', () => {
  function sessionHash(sessionKey: string): string {
    return createHash('sha256').update(sessionKey).digest('hex').slice(0, 16)
  }

  test('默认关:CLI 收到 CURSOR_AGENT_DISABLE_DEBUG_LOG=1,不建日志目录', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'ochome')
    mkdirSync(ocHome, { recursive: true })
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: { ...f.env, OPENCLAUDE_HOME: ocHome, OC_SESSION_KEY: 'agent:main:webchat:dm:g1' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.capture, 'disable-debug'), 'utf8').trim(), '1')
    assert.equal(existsSync(join(ocHome, 'logs', 'cursor-cli')), false)
  })

  test('开:stderr 双写入 0600 日志、仍回传网关、退出码透传、临时 HOME 已删', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'ochome')
    mkdirSync(ocHome, { recursive: true })
    const sessionKey = 'agent:main:webchat:dm:debug1'
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OPENCLAUDE_HOME: ocHome,
        OC_SESSION_KEY: sessionKey,
        OPENCLAUDE_CURSOR_AGENT_DEBUG: '1',
        OC_CURSOR_TEST_STDERR: '1',
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    // stderr 照常回传(tee 不吞流)。
    assert.match(result.stderr, /FAKE_DEBUG_LINE/)
    // stdout 逐字节不变(无管道污染)。
    assert.match(result.stdout, /"type":"result"/)
    // CLI 自己的 debug 日志未被禁用。
    assert.equal(readFileSync(join(f.capture, 'disable-debug'), 'utf8').trim(), 'unset')
    // durable 日志:0600 文件、0700 目录、内容含 stderr。
    const logDir = join(ocHome, 'logs', 'cursor-cli')
    const logFile = join(logDir, `cursor-cli-${sessionHash(sessionKey)}.log`)
    assert.ok(existsSync(logFile), 'durable debug log must exist')
    assert.equal(statSync(logDir).mode & 0o777, 0o700)
    assert.equal(statSync(logFile).mode & 0o777, 0o600)
    assert.match(readFileSync(logFile, 'utf8'), /FAKE_DEBUG_LINE/)
    // 临时 HOME 已随 turn 销毁(debug 不改变一次性生命周期)。
    const ephemeralHome = readFileSync(join(f.capture, 'home'), 'utf8').trim()
    assert.equal(spawnSync('test', ['!', '-e', ephemeralHome]).status, 0)
    // 密钥不进日志。
    assert.doesNotMatch(readFileSync(logFile, 'utf8'), /crsr_dummy/)
  })

  test('开 + CLI 失败:非零退出码原样透传(tee 不吞状态)', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'ochome')
    mkdirSync(ocHome, { recursive: true })
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OPENCLAUDE_HOME: ocHome,
        OC_SESSION_KEY: 'agent:main:webchat:dm:debug2',
        OPENCLAUDE_CURSOR_AGENT_DEBUG: '1',
        OC_CURSOR_TEST_FAIL_ON_KEY: 'crsr_dummy',
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
  })

  test('日志目录被 symlink 劫持 → fail-open 无日志,turn 正常完成', () => {
    const f = fixture()
    const ocHome = join(f.dir, 'ochome')
    const evil = join(f.dir, 'evil-target')
    mkdirSync(join(ocHome, 'logs'), { recursive: true })
    mkdirSync(evil, { recursive: true })
    symlinkSync(evil, join(ocHome, 'logs', 'cursor-cli'))
    const result = spawnSync(f.wrapper, ['--', 'hello'], {
      cwd: f.dir,
      env: {
        ...f.env,
        OPENCLAUDE_HOME: ocHome,
        OC_SESSION_KEY: 'agent:main:webchat:dm:debug3',
        OPENCLAUDE_CURSOR_AGENT_DEBUG: '1',
        OC_CURSOR_TEST_STDERR: '1',
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    // symlink 目标不得收到任何日志;CLI 回到禁用 debug 的默认行为。
    assert.equal(spawnSync('sh', ['-c', `ls -A ${evil} | wc -l`], { encoding: 'utf8' }).stdout.trim(), '0')
    assert.equal(readFileSync(join(f.capture, 'disable-debug'), 'utf8').trim(), '1')
  })
})
