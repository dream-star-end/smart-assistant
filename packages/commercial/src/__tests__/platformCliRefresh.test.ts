import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const entry = new URL("../../agent-sandbox/platform-runtime/entrypoint/", import.meta.url);
const modulePath = new URL("platformBundle.ts", entry).href;

// Like entrypointPlatform.test.ts, load the uncompiled container source by
// variable URL, keeping it out of the commercial tsc root.
async function fixture() {
  const { watchPlatformCliLinks } = await import(modulePath);
  const tmp = fs.mkdtempSync(join(tmpdir(), "platform-cli-refresh-"));
  const root = join(tmp, "platform"), userBin = join(tmp, "user"), system = join(tmp, "system");
  const rev = (id: string) => "bundles/" + id.repeat(12);
  const bin = (id: string) => join(root, rev(id), "bin");
  for (const p of [bin("a"), bin("b"), userBin, system]) fs.mkdirSync(p, { recursive: true });
  function flip(id: string) {
    fs.symlinkSync(rev(id), join(root, "next"));
    fs.renameSync(join(root, "next"), join(root, "current"));
  }
  flip("a");
  const cli = (dir: string, name: string, text: string) =>
    fs.writeFileSync(join(dir, name), "#!/bin/sh\necho " + text + "\n", { mode: 0o755 });
  const warnings: string[] = [];
  function start(ops: Record<string, unknown> = {}) {
    // Real fs, real inotify. Simulate the supervisor-owned platform volume
    // without root, sudo, a running gateway or user data.
    const io = { ...fs, lstatSync(path: string, options?: { throwIfNoEntry: false }) {
      const st = fs.lstatSync(path, options);
      if (st && (path.startsWith(root + "/") || path === root)) st.uid = 0;
      return st;
    }, ...ops };
    return watchPlatformCliLinks({
      fs: io, root, userBin, uid: process.getuid!(), otherBins: new Set([system]),
      reserved: new Set(["oc-memory", "oc-docx"]), warn: () => warnings.push("unavailable"),
    });
  }
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  return { root, userBin, system, bin, cli, flip, start, cleanup, warnings };
}

test("an atomic platform flip exposes new commands without a restart; existing shells follow rollback", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  f.cli(f.bin("a"), "oc-first", "old");
  f.cli(f.bin("b"), "oc-first", "new");
  f.cli(f.bin("b"), "oc-future", "added");
  const stop = f.start();
  assert.ok(stop);
  t.after(stop);
  const run = (name: string) => execFileSync("/bin/bash", ["-c", name],
    { encoding: "utf8", env: { ROOT: f.root, PATH: f.userBin + ":" + f.system + ":/usr/bin:/bin" } }).trim();
  assert.equal(run("oc-first"), "old");
  f.flip("b");
  const added = join(f.userBin, "oc-future");
  for (let i = 0; i < 100 && !fs.existsSync(added); i++) await delay(10);
  assert.equal(fs.readlinkSync(added), join(f.root, "current/bin/oc-future"));
  assert.equal(run("oc-future"), "added");
  // Force Bash to cache the resolved alias, then roll back in that very
  // shell: the name must not keep executing the superseded revision.
  fs.symlinkSync("bundles/aaaaaaaaaaaa", join(f.root, "rollback"));
  assert.equal(run('oc-first && mv -Tf "$ROOT/rollback" "$ROOT/current" && oc-first'), "new\nold");
  assert.equal(run("command -v oc-future || echo absent"), "absent");
  f.cli(f.system, "oc-future", "fallback");
  assert.equal(run("oc-future"), "fallback");
  assert.deepEqual(f.warnings, []);
});

test("only sealed, nonreserved oc-* executables are eligible, no clobber even after a collision race", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  for (const name of ["oc-user", "oc-system", "oc-memory", "oc-docx", "oc-foreign", "oc-race",
    "oc-ok", "oc-unsafe.sh", "oc-inert", "oc-mutable", "oc-A", "ths", "sh", "sudo"]) {
    if (name === "oc-inert") fs.writeFileSync(join(f.bin("a"), name), "not executable");
    else f.cli(f.bin("a"), name, "platform");
  }
  f.cli(f.userBin, "oc-user", "user");
  f.cli(f.system, "oc-system", "system");
  fs.symlinkSync("missing", join(f.userBin, "oc-foreign"));
  fs.symlinkSync("oc-ok", join(f.bin("a"), "oc-link"));
  fs.mkdirSync(join(f.bin("a"), "oc-dir"));
  const stop = f.start({
    lstatSync(path: string, options?: { throwIfNoEntry: false }) {
      const st = fs.lstatSync(path, options);
      if (st && path.startsWith(f.root)) st.uid = path.endsWith("oc-mutable") ? 123 : 0;
      return st;
    },
    symlinkSync(source: string, target: string) {
      if (target.endsWith("/oc-race")) fs.writeFileSync(target, "winner");
      fs.symlinkSync(source, target);
    },
  });
  t.after(stop);
  assert.deepEqual(fs.readdirSync(f.userBin).sort(), ["oc-foreign", "oc-ok", "oc-race", "oc-user"]);
  assert.equal(fs.readlinkSync(join(f.userBin, "oc-foreign")), "missing");
  assert.equal(fs.readFileSync(join(f.userBin, "oc-race"), "utf8"), "winner");
  assert.match(fs.readFileSync(join(f.userBin, "oc-user"), "utf8"), /echo user/);
  assert.deepEqual(f.warnings, []);
});

test("no alias on an untrusted pointer, user-bin substitution, or missing watch service", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  f.cli(f.bin("a"), "oc-ok", "ok");
  f.start({ watch() { throw new Error("no inotify"); } });
  assert.deepEqual(f.warnings, ["unavailable"]);
  assert.deepEqual(fs.readdirSync(f.userBin), []);
  fs.renameSync(f.userBin, f.userBin + "-saved");
  fs.symlinkSync(f.system, f.userBin);
  f.start()();
  assert.deepEqual(fs.readdirSync(f.system), []);
  fs.unlinkSync(f.userBin);
  fs.renameSync(f.userBin + "-saved", f.userBin);
  fs.unlinkSync(join(f.root, "current"));
  fs.symlinkSync(f.bin("a") + "/..", join(f.root, "current"));
  f.start()();
  assert.deepEqual(fs.readdirSync(f.userBin), []);
});
