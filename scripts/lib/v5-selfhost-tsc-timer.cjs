'use strict';

// npm and Vite inherit this preload too; only the actual TypeScript CLI records time.
// Nothing here may write to the compiler's streams: even one byte changes late-push
// eligibility. Neither the sidecar nor the seconds file is typecheck evidence.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { dirname, join } = require('node:path');
const started = process.hrtime.bigint();
const startMs = Date.now();
const unknown = 'unknown';

// Observe only bounded regular files, never follow a final symlink or block on
// a FIFO. This smaller telemetry limit does NOT change the seeder's 64 MiB cap.
function snapshot(path, limit = 2 * 1024 * 1024) {
  let fd;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > limit) return 'not_sampled';
    const bytes = Buffer.alloc(st.size);
    return fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length ? bytes : 'short_read';
  } catch (err) {
    return err.code === 'ENOENT' ? 'missing' : 'unreadable';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function digest(bytes) {
  return Buffer.isBuffer(bytes) ? createHash('sha256').update(bytes).digest('hex') : unknown;
}

// Compare by path, never by file ID: IDs are local to each buildinfo.
// A reverse closure estimates exposure, NOT the number of files TS checked.
function reverseGraph(info) {
  if (!info.referencedMap || !info.fileIdsList) return null;
  const reverse = new Map();
  let budget = 100_000;
  for (const [file, list] of info.referencedMap) {
    for (const dep of info.fileIdsList[list - 1]) {
      if (--budget < 0) return null;
      if (!reverse.has(dep)) reverse.set(dep, []);
      reverse.get(dep).push(file);
    }
  }
  return reverse;
}

function reachable(reverse, changed) {
  if (!reverse) return unknown;
  const seen = new Set(changed);
  for (const id of seen) {
    for (const file of reverse.get(id) || []) seen.add(file);
  }
  return seen.size;
}

function buildInfo(bytes) {
  if (!Buffer.isBuffer(bytes)) return bytes;
  try {
    const data = JSON.parse(bytes);
    if (!Array.isArray(data?.fileNames) || !Array.isArray(data.fileInfos) ||
        !data.fileNames.length || data.fileInfos.length !== data.fileNames.length ||
        typeof data.version !== 'string') return 'not_incremental';
    return data;
  } catch {
    return 'invalid_json';
  }
}

function compare(seedBytes, resultBytes, version) {
  const before = buildInfo(seedBytes);
  if (typeof before === 'string') return 'seed=' + before;
  if (version === unknown) return 'seed=version_unknown';
  if (before.version !== version) return 'seed=version_mismatch';
  const after = buildInfo(resultBytes);
  if (typeof after === 'string' || after.version !== version) return 'seed=version_match delta=unknown';

  const fileVersion = (f) => typeof f === 'string' ? f : f.version;
  // TS 5.9 encodes signature === version as a string or an omitted field;
  // false is an explicitly absent signature, not a version match.
  const signature = (f) => f.signature ?? fileVersion(f);
  const old = new Map(before.fileNames.map((name, i) => [name, before.fileInfos[i]]));
  const changed = [];
  const shapes = [];
  let versionAsSignature = 0;
  let added = 0;
  after.fileNames.forEach((name, i) => {
    const prev = old.get(name);
    const next = after.fileInfos[i];
    if (prev === undefined) {
      added++;
      changed.push(i + 1);
    } else if (fileVersion(prev) !== fileVersion(next)) {
      changed.push(i + 1);
      if (signature(prev) === fileVersion(prev)) versionAsSignature++;
      if (signature(prev) !== signature(next)) shapes.push(i + 1);
    }
    old.delete(name);
  });
  const reverse = reverseGraph(after);
  const optionsMatch = JSON.stringify(before.options) === JSON.stringify(after.options);
  const delta = !optionsMatch ? 'options_changed' : changed.length || old.size ? 'inputs_changed' : 'same_versions';
  return `seed=version_match delta=${delta} files=${after.fileNames.length} changed=${changed.length - added} ` +
    `added=${added} removed=${old.size} reachable=${reachable(reverse, changed)} ` +
    `version_as_signature=${versionAsSignature} signature_changed=${shapes.length} signature_reachable=${reachable(reverse, shapes)}`;
}

function report(output, cli, seed, seconds) {
  const { maxRSS, userCPUTime, systemCPUTime } = process.resourceUsage();
  const root = dirname(dirname(cli));
  const pkg = snapshot(join(root, 'package.json'));
  let version = unknown;
  try {
    const v = JSON.parse(pkg).version;
    if (typeof v === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+[-.a-zA-Z0-9]{0,48}$/.test(v)) version = v;
  } catch {
    // A missing manifest must not hide the other metrics.
  }
  // Stable across staging paths; deliberately separate from the CI tree stamp.
  const hashes = [digest(pkg), digest(snapshot(cli)), ...['tsc.js', '_tsc.js'].map(
    name => digest(snapshot(join(root, 'lib', name), 12 * 1024 * 1024)))];
  const tool = hashes.includes(unknown) ? unknown : digest(Buffer.from([process.version, ...hashes].join('\n')));
  const config = digest(snapshot('tsconfig.json'));
  const lock = digest(snapshot('../../package-lock.json', 8 * 1024 * 1024));
  const result = snapshot('tsconfig.tsbuildinfo');
  const metrics = `elapsed_ms=${Math.round(seconds * 1000)} start_ms=${startMs} peak_rss_kib=${maxRSS} ` +
    `cpu_ms=${Math.round((userCPUTime + systemCPUTime) / 1000)} node=${process.version} ts=${version} ` +
    `tool_sha256=${tool} config_sha256=${config} lock_sha256=${lock} ` +
    `seed_sha256=${digest(seed)} output_sha256=${digest(result)}`;
  let delta = 'seed=unreadable';
  try {
    delta = compare(seed, result, version);
  } catch {
    // An unfamiliar or damaged buildinfo is the compiler's decision, not ours.
  }
  fs.writeFileSync(output + '.diag', `${metrics} ${delta}\n`, { flag: 'wx', mode: 0o600 });
}

try {
  const output = process.env.OC_V5_SELFHOST_TSC_TIMER_FILE;
  const cli = output && fs.realpathSync(process.argv[1]);
  if (cli && cli.endsWith('/typescript/bin/tsc')) {
    let seed;
    process.once('exit', () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      try {
        fs.writeFileSync(output, `${seconds.toFixed(3)}\n`);
      } catch {
        // Metrics are observational, including when the private output is unavailable.
      }
      try {
        report(output, cli, seed, seconds);
      } catch {
        // Independent of both the numeric timer and the compiler exit status.
      }
    });
    seed = snapshot('tsconfig.tsbuildinfo');
  }
} catch {
  // A preload in a non-file Node invocation (for example node -e) has no CLI path.
}
