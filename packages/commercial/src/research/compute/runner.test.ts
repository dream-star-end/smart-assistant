import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scienceRemover } from "../../compute-pool/scienceArchive.js";
import type Docker from "dockerode";
import { createScienceRunner } from "./runner.js";
import { MAX_CSV_BYTES, SCIENCE_MAX_SECONDS, supervisor } from "./sandboxPrograms.js";

const dir = mkdtempSync(join(tmpdir(), "oc-science-archive-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const dispose = scienceRemover(dir);
const key = "63eb7742-5a39-483e-badf-0383a2e6bb78";
const image = "sha256:" + "9".repeat(64);
const containerId = "1".repeat(64);
const req = { engine: "python" as const, params: { scale: 1 }, script: 'print("private-value")', inputCsv: "t,x\n0,2" };
const startedAt = "2026-12-22T00:01:00.125000000Z";

function frame(s: string) {
  const data = Buffer.from(s);
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

function harness() {
  const seen = {
    stdin: new PassThrough(), reply: new PassThrough(), addresses: [] as string[], options: {} as Docker.ContainerCreateOptions,
    worker: {} as Docker.ExecCreateOptions, input: "", removed: false,
    logs: Buffer.from(frame("P75\n")), failStart: false, failCreate: false,
    inspection: {
      Id: containerId, Name: "/oc-science-" + key, Config: { Labels: { "com.openclaude.science.job": key } },
      State: { Status: "running", Running: true, StartedAt: startedAt, ExitCode: 0, OOMKilled: false },
    },
  };
  const container = {
    id: containerId,
    async inspect() {
      if (seen.removed) throw { statusCode: 404 };
      return seen.inspection;
    },
    async start() { if (seen.failStart) throw new Error("start"); },
    async attach() {
      const stream = seen.stdin;
      stream.on("data", s => { seen.input += s; });
      return stream;
    },
    async exec(opts: Docker.ExecCreateOptions) {
      seen.worker = opts;
      return { async start(start: Docker.ExecStartOptions) { assert.equal(start.Detach, true); return seen.reply; } };
    },
    async logs() { return seen.logs; },
    async remove(options: Docker.ContainerRemoveOptions) {
      assert.equal(options.force, true);
      seen.removed = true;
    },
  };
  const docker = {
    async createContainer(options: Docker.ContainerCreateOptions) {
      if (seen.failCreate) throw { statusCode: 409 };
      seen.options = options;
      return container;
    },
    getContainer(address: string) { seen.addresses.push(address); return container; },
  } as unknown as Docker;
  return { seen, runner: createScienceRunner({ docker, image, dispose }), docker };
}

test("launch confines both processes and sends input once outside Docker metadata", async () => {
  const { runner, seen } = harness();
  await runner.start(key, req);
  assert.deepEqual(JSON.parse(seen.input), req);
  assert.equal(seen.stdin.destroyed, true);
  assert.equal(seen.reply.destroyed, true);
  assert.equal(JSON.stringify([seen.options, seen.worker]).includes("private-value"), false);
  assert.equal(JSON.stringify([seen.options, seen.worker]).includes("t,x"), false);
  const config = seen.options.HostConfig!;
  assert.equal(seen.options.User, "65534:65534");
  assert.equal(seen.worker.User, "1000:1000");
  assert.equal(config.Privileged, false);
  assert.equal(config.ReadonlyRootfs, true);
  assert.equal(config.NetworkMode, "none");
  assert.equal(config.Binds, undefined);
  assert.equal(config.Mounts, undefined);
  assert.deepEqual(config.CapDrop, ["ALL"]);
  assert.deepEqual(config.SecurityOpt, ["no-new-privileges:true"]);
  assert.ok(config.Memory && config.NanoCpus && config.PidsLimit);
  assert.equal(SCIENCE_MAX_SECONDS, 10800);
  assert.match(supervisor, /10800 - \(time.monotonic\(\) - started\)/);
});

test("reconnect reads live progress and bounded UTF-8 independent of Docker frame boundaries", async () => {
  const { runner, seen, docker } = harness();
  await runner.start(key, req);
  const resumed = createScienceRunner({ docker, image: "new-image", dispose });
  assert.deepEqual(await resumed.inspect(key), { state: "running", progress: 75, startedAt });
  Object.assign(seen.inspection.State, { Status: "exited", Running: false });
  const csv = "t,位移\n0,0\n1,42\n";
  const data = Buffer.from(csv);
  seen.logs = Buffer.concat([frame("P12\nD"), frame(data.toString("base64") + "\nZ" + data.length + "\n")]);
  assert.deepEqual(await resumed.inspect(key), { state: "completed", startedAt, progress: 100, resultCsv: csv });
  seen.logs = frame("DZA==\nZ23\n");
  assert.equal((await resumed.inspect(key)).state, "failed");
  seen.logs = frame("DZA=\nZ1\n");
  assert.equal((await resumed.inspect(key)).state, "failed");
  seen.logs = Buffer.from([1, 0]);
  assert.equal((await resumed.inspect(key)).state, "failed");
  seen.inspection.State.ExitCode = 124;
  assert.equal((await resumed.inspect(key)).state, "timed_out");
  seen.inspection.State.ExitCode = 1;
  seen.logs = frame("E" + Buffer.from("missing\0result.csv").toString("base64") + "\n");
  assert.equal((await resumed.inspect(key)).error, "missing result.csv");
  seen.inspection.State.OOMKilled = true;
  assert.match((await resumed.inspect(key)).error ?? "", /内存/);
});

test("remove is ID-pinned, idempotent and fail-closed for unrelated containers", async () => {
  const { runner, seen } = harness();
  seen.logs = frame("D" + Buffer.from("private result").toString("base64") + "\n");
  Object.assign(seen.inspection.State, { Error: "private diagnostic", OOMKilled: true, ExitCode: 137 });
  await runner.remove(key);
  const log = readdirSync(dir).find(f => f.endsWith("-science_finished.log"));
  assert.ok(log);
  const saved = readFileSync(join(dir, log), "utf8");
  assert.equal(JSON.parse(saved).oom, true);
  assert.equal(JSON.parse(saved).exitCode, 137);
  assert.ok(!saved.includes("private") && !saved.includes(Buffer.from("private result").toString("base64")));
  assert.deepEqual(seen.addresses, ["oc-science-" + key, containerId]);
  assert.equal((await runner.inspect(key)).state, "missing");
  await runner.remove(key);
  seen.removed = false;
  seen.inspection.Config.Labels["com.openclaude.science.job"] = "different";
  await assert.rejects(runner.inspect(key), /归属/);
  await assert.rejects(runner.remove(key), /归属/);
  assert.equal(seen.removed, false);
});

test("a launch failure cleans only a newly created job, not a name collision", async () => {
  const { runner, seen } = harness();
  await assert.rejects(runner.start("../x", req), /标识/);
  await assert.rejects(runner.start(key, { ...req, inputCsv: "x".repeat(MAX_CSV_BYTES + 1) }), /限制/);
  await assert.rejects(runner.start(key, { ...req, engine: "matlab" as never }), /引擎/);
  assert.deepEqual(seen.options, {});
  seen.failCreate = true;
  await assert.rejects(runner.start(key, req), { statusCode: 409 });
  assert.equal(seen.removed, false);
  seen.failCreate = false;
  seen.failStart = true;
  await assert.rejects(runner.start(key, req), /start/);
  assert.equal(seen.removed, true);
});
