import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const helper = readFileSync(join(root, 'install-cjk-fonts.sh'), 'utf8');
const sources = `Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;
// The helper already requires Python for source conversion. Use a tiny exec
// shim instead of nesting a new Node runtime at every sudo/timeout/apt hop.
const stub = `#!/usr/bin/env python3
import json, os, sys
cmd, args = os.path.basename(sys.argv[0]), sys.argv[1:]
scenario = os.environ['FONT_CASE']
source = None
for arg in args:
    if arg.startswith('Dir::Etc::sourcelist='):
        with open(arg.split('=', 1)[1]) as f:
            source = f.read()
with open(os.path.join(os.environ['FONT_CASE_DIR'], 'calls.jsonl'), 'a') as f:
    print(json.dumps(dict(cmd=cmd, args=args, source=source)), file=f)
if cmd in ('timeout', 'sudo'):
    argv = args[2:] if cmd == 'timeout' else args[1:] if args[:1] == ['-n'] else args
    os.execvp(argv[0], argv)
elif cmd == 'apt-cache':
    print('  Candidate: 1:20230817+repack1-3')
elif cmd == 'apt-get':
    if 'update' in args and (scenario == 'signature' or (scenario == 'update-primary-fails' and not source)):
        sys.exit(100)
    if scenario == 'install-fails' and '--no-download' in args:
        sys.exit(41)
    if '--download-only' in args:
        if scenario in ('corrupt', 'both-fail'):
            sys.exit(100)
        if scenario not in ('primary', 'update-primary-fails') and not source:
            sys.exit(124)
elif cmd == 'dpkg-query':
    version = '1:stale' if scenario == 'wrong-version' else '1:20230817+repack1-3'
    status = 'unpacked' if scenario == 'missing-package' else 'installed'
    print(version if any('Version' in arg for arg in args) else status)
elif cmd == 'fc-match':
    print('DejaVu Sans' if scenario == 'missing-font' else 'Noto Sans CJK SC')
else:
    sys.exit(99)
`;

function runCase(scenario, input = sources, actions = 'true') {
  const dir = mkdtempSync(join(tmpdir(), 'oc-font-helper-test-'));
  try {
    const bin = join(dir, 'bin'); mkdirSync(bin); mkdirSync(join(dir, 'runner'));
    const inputPath = join(dir, 'ubuntu.sources'); writeFileSync(inputPath, input);
    // Only map the fixed runner source path into this private fixture view.
    assert.equal(helper.split('/etc/apt/sources.list.d/ubuntu.sources').length, 2);
    const script = join(dir, 'install.sh'); writeFileSync(script, helper.replace('/etc/apt/sources.list.d/ubuntu.sources', inputPath));
    writeFileSync(join(bin, 'fake.py'), stub); chmodSync(join(bin, 'fake.py'), 0o755);
    for (const name of ['sudo', 'timeout', 'apt-get', 'apt-cache', 'dpkg-query', 'fc-match']) symlinkSync('fake.py', join(bin, name));
    const r = spawnSync('bash', [script], {encoding:'utf8', timeout:10000, env:{...process.env, PATH:`${bin}:${process.env.PATH}`, GITHUB_ACTIONS:actions, RUNNER_TEMP:join(dir,'runner'), FONT_CASE:scenario, FONT_CASE_DIR:dir}});
    const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s));
    assert.equal(readFileSync(inputPath, 'utf8'), input, 'original runner sources stay byte-identical');
    return { ...r, calls };
  } finally { rmSync(dir, {recursive:true, force:true}); }
}

function downloads(r) { return r.calls.filter(c => c.cmd === 'apt-get' && c.args.includes('--download-only')); }
function installs(r) { return r.calls.filter(c => c.cmd === 'apt-get' && c.args.includes('--no-download')); }

test('CJK primary success retains exact version and does not switch sources', () => {
  const r = runCase('primary'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /CJK_FONTS_READY/);
  assert.equal(downloads(r).length, 1); assert.equal(downloads(r)[0].source, null);
  assert.equal(installs(r).length, 1); assert.ok(installs(r)[0].args.includes('fonts-noto-cjk=1:20230817+repack1-3'));
  assert.deepEqual(r.calls.filter(c => c.cmd === 'timeout').map(c => c.args[1]), ['60s', '45s']);
});

test('CJK timeout switches mirror+file once and preserves suites components and signature scope', () => {
  const r = runCase('timeout'); assert.equal(r.status, 0, r.stderr); assert.equal(downloads(r).length, 2);
  const fallback = downloads(r)[1]; assert.ok(fallback.source); assert.doesNotMatch(fallback.source, /mirror\+file|azure/);
  assert.match(fallback.source, /URIs: https:\/\/archive\.ubuntu\.com\/ubuntu/);
  assert.match(fallback.source, /URIs: https:\/\/security\.ubuntu\.com\/ubuntu/);
  for (const field of ['Suites','Components','Signed-By']) assert.deepEqual(fallback.source.split('\n').filter(s => s.startsWith(`${field}:`)), sources.split('\n').filter(s => s.startsWith(`${field}:`)));
  assert.ok(fallback.args.includes('Dir::Etc::sourceparts=-')); assert.equal(installs(r).length, 1);
  assert.deepEqual(r.calls.filter(c => c.cmd === 'timeout').map(c => c.args[1]), ['60s', '45s', '60s', '90s']);
  assert.equal(installs(r)[0].source, fallback.source);
  assert.ok(installs(r)[0].args.includes('fonts-noto-cjk=1:20230817+repack1-3'));
});

test('CJK primary update failure cannot continue into a successful stale-cache download', () => {
  const r = runCase('update-primary-fails'); assert.equal(r.status, 0, r.stderr);
  const updates = r.calls.filter(c => c.cmd === 'apt-get' && c.args.includes('update'));
  assert.equal(updates.length, 2, 'failed primary update must switch sources before candidate/download');
  assert.equal(downloads(r).length, 1); assert.ok(downloads(r)[0].source);
});

for (const scenario of ['both-fail','signature','corrupt','missing-package','missing-font','wrong-version','install-fails']) {
  test(`CJK prerequisite remains a failure: ${scenario}`, () => {
    const r = runCase(scenario); assert.notEqual(r.status, 0); assert.doesNotMatch(r.stdout, /CJK_FONTS_READY/);
    if (['both-fail','signature','corrupt'].includes(scenario)) assert.equal(installs(r).length, 0);
    else assert.equal(installs(r).length, 1);
    if (scenario === 'install-fails') assert.equal(r.status, 41);
    assert.ok(downloads(r).length <= 2);
  });
}

test('CJK fallback rejects an unrecognized source without changing the runner file', () => {
  const r = runCase('timeout', sources.replaceAll('mirror+file:/etc/apt/apt-mirrors.txt', 'https://unrecognized.invalid/ubuntu'));
  assert.notEqual(r.status, 0); assert.equal(downloads(r).length, 1); assert.equal(installs(r).length, 0);
});
