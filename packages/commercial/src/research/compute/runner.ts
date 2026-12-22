import type { Duplex } from "node:stream";
import { scriptBytes as scriptLimit } from "./limits.js";
import type Docker from "dockerode";
import { resolveEngine, type Spec } from "./contract.js";
import { bootstrap, MAX_CSV_BYTES, MAX_HANDOFF_BYTES, supervisor } from "./sandboxPrograms.js";

type Request = Omit<Spec, "title">;

export type RunnerStatus = {
  state: "missing" | "starting" | "running" | "completed" | "failed" | "timed_out";
  startedAt?: string;
  progress?: number;
  resultCsv?: string;
  error?: string;
};

export interface ScienceRunner {
  start(key: string, spec: Request): Promise<void>;
  inspect(key: string): Promise<RunnerStatus>;
  remove(key: string): Promise<void>;
}

const owner = "com.openclaude.science.job";
const memory = 2 * 1024 ** 3;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function nameFor(key: string) {
  if (!uuid.test(key)) throw new Error("科研任务标识无效");
  return "oc-science-" + key;
}

function payloadFor(req: Request) {
  if ("reason" in resolveEngine(req.engine)) throw new Error("此计算引擎尚未启用");
  if (!req.script || Buffer.byteLength(req.script) > scriptLimit ||
      Buffer.byteLength(req.inputCsv ?? "") > MAX_CSV_BYTES ||
      !Object.values(req.params).every(Number.isFinite)) throw new Error("科研任务内容不符合限制");
  const message = JSON.stringify({ engine: req.engine, script: req.script, params: req.params, inputCsv: req.inputCsv }) + "\n";
  if (Buffer.byteLength(message) > MAX_HANDOFF_BYTES) throw new Error("科研任务载荷过大");
  return message;
}

function options(name: string, key: string, image: string): Docker.ContainerCreateOptions {
  return {
    name, Image: image, Labels: { [owner]: key }, User: "65534:65534",
    Entrypoint: ["/usr/bin/python3"], Cmd: ["-I", "-B", "-u", "-c", supervisor],
    WorkingDir: "/tmp", NetworkDisabled: true, Healthcheck: { Test: ["NONE"] },
    Tty: false, OpenStdin: true, StdinOnce: true, AttachStdin: true,
    HostConfig: {
      Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true, NetworkMode: "none", IpcMode: "private", Init: false,
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=256m,mode=1777" },
      PidsLimit: 128, ShmSize: 32 * 1024 ** 2, Memory: memory, MemorySwap: memory,
      NanoCpus: 2_000_000_000, CpuShares: 256, OomScoreAdj: 500,
      Ulimits: [{ Name: "nofile", Soft: 512, Hard: 512 }, { Name: "core", Soft: 0, Hard: 0 }],
      LogConfig: { Type: "json-file", Config: { "max-size": "4m", "max-file": "1" } },
      AutoRemove: false, RestartPolicy: { Name: "no" },
    },
  };
}

async function launch(container: Docker.Container, message: string) {
  // Feed files once over a local Docker stream; no program text in config, env,
  // arguments, image layers, or shell commands. The exec needs no client after start.
  await container.start();
  const pipe = await container.attach({ stream: true, hijack: true, stdin: true, stdout: false, stderr: false }) as Duplex;
  try {
    await new Promise<void>((resolve, reject) => {
      pipe.on("error", reject);
      pipe.once("finish", resolve);
      pipe.once("close", () => reject(new Error("科研任务输入流已断开")));
      pipe.resume();
      pipe.end(message);
    });
  } finally {
    // Half-closing a hijacked socket does not release the daemon's read side.
    pipe.destroy();
  }
  const worker = await container.exec({
    User: "1000:1000", Privileged: false, WorkingDir: "/tmp",
    Cmd: ["/usr/bin/python3", "-I", "-B", "-u", "-c", bootstrap],
  });
  // Detached exec acknowledges with an HTTP response stream (not the worker).
  const response = await worker.start({ Detach: true, Tty: false });
  response.resume();
  response.destroy();
}

function isMissing(e: unknown) {
  return !!e && typeof e === "object" && "statusCode" in e && e.statusCode === 404;
}

// Inspect by deterministic name; pin all subsequent calls to the exact ID.
// An unrelated container (including a colliding name) is never adopted or removed.
async function locate(docker: Docker, key: string) {
  const name = nameFor(key);
  const info = await docker.getContainer(name).inspect();
  if (info.Config.Labels?.[owner] !== key || info.Name !== "/" + name || !/^[0-9a-f]{64}$/.test(info.Id)) {
    throw new Error("科研容器归属不一致");
  }
  return { container: docker.getContainer(info.Id), state: info.State };
}

// Docker non-TTY logs use 8 byte headers. Frames need not align to lines.
function records(logs: Buffer): string[] {
  const parts: Buffer[] = [];
  let pos = 0;
  while (pos < logs.length) {
    if (logs.length - pos < 8 || logs[pos] !== 1) return [];
    const end = pos + 8 + logs.readUInt32BE(pos + 4);
    if (end > logs.length) return [];
    parts.push(logs.subarray(pos + 8, end));
    pos = end;
  }
  return Buffer.concat(parts).toString("ascii").trimEnd().split("\n");
}

function finish(lines: string[], code: number): RunnerStatus {
  const last = lines.at(-1) ?? "";
  if (code !== 0 && last.startsWith("E")) {
    // Error output is untrusted too; in particular NUL cannot enter PostgreSQL text.
    const message = Buffer.from(last.slice(1), "base64").toString("utf8")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().slice(-2048);
    return { state: "failed", error: message || "程序执行失败" };
  }
  if (code === 0 && /^Z[0-9]+$/.test(last)) {
    const chunks: Buffer[] = [];
    for (const line of lines.slice(0, -1)) {
      if (/^P\d{1,2}$/.test(line)) continue;
      const bytes = Buffer.from(line.slice(1), "base64");
      if (!bytes.length || "D" + bytes.toString("base64") !== line) {
        return { state: "failed", error: "结果帧损坏" };
      }
      chunks.push(bytes);
    }
    const data = Buffer.concat(chunks);
    if (data.length && data.length <= MAX_CSV_BYTES && data.length === Number(last.slice(1))) {
      return { state: "completed", resultCsv: data.toString("utf8"), progress: 100 };
    }
  }
  return { state: "failed", error: "计算中断或结果不完整" };
}

async function status(container: Docker.Container, state: Docker.ContainerInspectInfo["State"]): Promise<RunnerStatus> {
  if (state.Status === "created") return { state: "starting" };
  const startedAt = state.StartedAt;
  if (state.Running) {
    const [last] = records(await container.logs({ stdout: true, tail: 1 }));
    return { startedAt, state: "running", progress: /^P\d{1,2}$/.test(last) ? Number(last.slice(1)) : undefined };
  }
  if (state.OOMKilled) return { startedAt, state: "failed", error: "计算超出内存上限" };
  if (state.ExitCode === 124) return { startedAt, state: "timed_out", error: "已达到 3 小时计算上限" };
  if (state.ExitCode === 70) return { startedAt, state: "failed", error: "计算容器未完成启动" };
  const lines = records(await container.logs({ stdout: true }));
  return { startedAt, ...finish(lines, state.ExitCode) };
}

export function createScienceRunner({ docker, image, dispose }: {
  docker: Docker;
  image: string;
  dispose: (container: Docker.Container, reason: string) => Promise<void>;
}): ScienceRunner {
  return {
    async start(key, spec) {
      const input = payloadFor(spec);
      const container = await docker.createContainer(options(nameFor(key), key, image));
      try {
        await launch(container, input);
      } catch (e) {
        await dispose(container, "science_launch_failure").catch(err => { if (!isMissing(err)) throw err; });
        throw e;
      }
    },
    async inspect(key) {
      try {
        const { container, state } = await locate(docker, key);
        return await status(container, state);
      } catch (e) {
        if (isMissing(e)) return { state: "missing" };
        throw e;
      }
    },
    async remove(key) {
      try {
        const { container } = await locate(docker, key);
        await dispose(container, "science_finished");
      } catch (e) {
        if (!isMissing(e)) throw e;
      }
    },
  };
}
