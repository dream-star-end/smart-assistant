/** Shared context, pure helpers, and egress/cleanup test harnesses for Box incident proofs. */
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { deflateSync } from "node:zlib";
import type {
  Api,
  Db,
  Journal,
  RouteHandler,
  createBoxIncidentProofFixture,
} from "../boxIncidentProofFixture.js";
import { scaledMs } from "../gateLoadScale.js";

export const LIVE_ONLY = "BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION";
export const PAST_IDLE_GATE = "PROOF_PAST_IDLE_GATE";

export type CleanupRegistry = Set<() => Promise<void> | void>;
export type BoxProofFixture = ReturnType<typeof createBoxIncidentProofFixture>;
export type BoxProofContext = {
  fixture: BoxProofFixture;
  candidate: string;
  cleanups: CleanupRegistry;
};

export function fail(message: string): never {
  throw new Error(`[box-incident-proofs] ${message}`);
}

export const tool = (name: string) => ({ name, description: name, input_schema: { type: "object" } });

/** A real solid-colour RGB PNG of the given pixel size. */
export function png(width: number, height: number): string {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3, 0x60);
  row[0] = 0;
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export function pngSize(data: string): [number, number] {
  const bytes = Buffer.from(data, "base64");
  if (bytes.readUInt32BE(0) !== 0x89504e47) fail("NOT_A_PNG");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

export async function echoCode(run: () => Promise<void> | void): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as { code?: unknown }).code ?? "THREW");
  }
  return "ACCEPTED";
}

/** Egress's two container-authenticated internal routes, served on loopback
 * by the product's own handlers over the real journal, and the environment a
 * user container has for reaching them. The gateway code under test calls
 * them with its own clients. */
export async function egressInternalRoutes(
  ctx: BoxProofContext,
  api: Api,
  journal: Journal,
  who: { uid: bigint; containerId: bigint },
  target: unknown,
  readCapsule?: unknown,
  holds?: unknown,
) {
  const { tick } = ctx.fixture;
  const identity = { resolve: async () => ({ uid: who.uid, containerId: who.containerId, apiKey: null }) };
  // OCV5-488: production also stops a parked leaf from the idle route; the proofs of the
  // adapter's own stop leave it off so each proves its mechanism alone.
  const routes: Record<string, RouteHandler> = {
    "/internal/box/stop": api.stopHandler({ identity, journal, coordinator: api.stopCoordinator(journal, target) }),
    "/internal/box/idle-proof": api.idleProofHandler({
      identity,
      journal,
      ...(readCapsule ? { readCapsule } : {}),
      ...(holds ? { stopParked: { journal: holds, coordinator: api.stopCoordinator(journal, target) } } : {}),
    }),
  };
  const calls: string[] = [];
  let idle: Promise<void> = Promise.resolve();
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    calls.push(path);
    // one journal session: requests are served one after another
    idle = idle
      .then(() =>
        routes[path]
          ? routes[path]!(req, res, { hostUuid: "proof-host", boundIp: "127.0.0.1" })
          : void res.writeHead(404).end(),
      )
      .catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") fail("EGRESS_ROUTES_NO_PORT");
  const keys = [
    "ANTHROPIC_BASE_URL",
    "OPENCLAUDE_V3_MASTER_BASE_URL",
    "OPENCLAUDE_V3_CONTAINER_TOKEN",
    "OC_BOX_IDLE_PROOF_WAIT_MS",
  ] as const;
  const before = keys.map((key) => process.env[key]);
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${address.port}/`;
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = process.env.ANTHROPIC_BASE_URL;
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = "oc-v3.proof-token";
  process.env.OC_BOX_IDLE_PROOF_WAIT_MS = "0";
  return {
    calls,
    /** Every request received so far has been answered. With `until`, first wait (bounded) for that path to
     * arrive: the adapter sends it asynchronously, and at load 40 it was not there after 50 ms (OCV5-557).
     * Then wait 500 ms more, ten times the old window, so a second one is still counted. */
    settled: async (until?: string) => {
      if (until) {
        const end = Date.now() + scaledMs(10_000);
        while (!calls.includes(until) && Date.now() < end) await tick(25);
        await tick(scaledMs(500));
      } else await tick(50);
      await idle;
    },
    close: async () => {
      keys.forEach((key, i) => {
        if (before[i] === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = before[i];
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A live session of the gateway's SessionManager on the Box native model. The
 * runner stands in for the CCB subprocess: an idle turn, when one is
 * dispatched, ends normally with no summary. */
export function gatewaySession(
  api: Api,
  sessionKey: string,
  counters: { submits: number; shutdowns: number },
  shutdown: () => Promise<void> = async () => {},
) {
  const runner = Object.assign(new EventEmitter(), {
    model: api.boxNative.model,
    engineId: "ccb",
    capabilities: {},
    isRunning: false,
    submitTurn: () => {
      counters.submits++;
      runner.isRunning = true;
      return { submitted: Promise.resolve(), end: () => {}, summary: Promise.resolve({}) };
    },
    shutdown: async () => {
      counters.shutdowns++;
      await shutdown();
      runner.isRunning = false;
    },
  });
  return {
    sessionKey,
    agentId: "main",
    channel: "webchat",
    peerId: sessionKey,
    title: "proof",
    startedAt: Date.now(),
    model: api.boxNative.model,
    _boxContextOwner: api.boxNative.owner,
    lock: Promise.resolve(),
    lastUsedAt: 0,
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    turns: 0,
    _lastCcbCumulativeCost: 0,
    toolUseIdToName: new Map(),
    executionTarget: { kind: "local" },
    providerTag: "ccb",
    runner,
  };
}

/** SessionManager.submit() refuses with IDLE_RECOVERY_PENDING while recovery is pending; admitted stops at contextOwner. */
export async function submitMessage(api: Api, session: unknown): Promise<"admitted" | "IDLE_RECOVERY_PENDING"> {
  const executionDescriptor = Object.defineProperty({}, "contextOwner", {
    get: () => {
      throw new Error(PAST_IDLE_GATE);
    },
  });
  try {
    await api.sessionManager.submit(
      session,
      "next message",
      () => {},
      undefined,
      api.boxNative.model,
      undefined,
      undefined,
      undefined,
      { modelAuthority: { executionDescriptor } },
    );
    return fail("SUBMIT_ENDED_RETURNED");
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const message = error instanceof Error ? error.message : String((error as { message?: unknown } | null | undefined)?.message ?? error);
    if (message === PAST_IDLE_GATE) return "admitted";
    if (code === "IDLE_RECOVERY_PENDING" && /^IDLE_RECOVERY_PENDING:([1-9]|1[0-5])$/.test(message)) return "IDLE_RECOVERY_PENDING";
    return fail(`SUBMIT_ENDED_${String(code)}_${message}`);
  }
}

/** The cleanup worker egress runs, on the real journal, reaching each run's own Box account. */
export function boxCleanupWorker(
  api: Api,
  journal: Journal,
  turns: ReadonlyArray<ReturnType<BoxProofFixture["boxTurn"]>>,
  holds?: unknown,
) {
  return api.cleanupWorker({
    journal,
    staleResumeProofWaitMs: 300,
    ...(holds ? { holds } : {}),
    resolver: {
      resolve: async (args: { requiredAccountId: bigint }) => {
        const turn = turns.find((item) => item.host.target.accountId === args.requiredAccountId);
        if (!turn) throw Object.assign(new Error("BOX_ACCOUNT_UNAVAILABLE"), { code: "BOX_ACCOUNT_UNAVAILABLE" });
        return turn.host.target;
      },
    },
  });
}

/** The journal row has been in its state this long, as the worker's listing reads it. */
export const aged = (db: Db, requestId: string, interval: string, created = false) =>
  db.query(
    `UPDATE request_finalize_journal SET updated_at=NOW()-$2::interval${created ? ", created_at=NOW()-$2::interval" : ""}
    WHERE request_id=$1`,
    [requestId, interval],
  );

/** After a parked run was closed: its idle proof reads failed and the session's next message runs. */
export async function sessionReleased(
  ctx: BoxProofContext,
  api: Api,
  db: Db,
  journal: Journal,
  who: { uid: bigint; containerId: bigint; sessionId: string },
  turnKey: string,
  label: string,
): Promise<void> {
  const { prechecked, boxHost, spoolOf, cliInit, FINAL_ANSWER, must } = ctx.fixture;
  const idle = await journal.readIdleProof({ ...who, turnKey });
  if (idle.status !== "failed") fail(`${label}_IDLE_${idle.status}`);
  const requestId = `${label.toLowerCase().replaceAll("_", "-")}-next`;
  await prechecked(api, db, { ...who, requestId, turnKey: "d".repeat(64) });
  const next = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
    capacityWaitMs: 500,
    real: { journal, ...who, accountId: who.containerId, requestId, turnKey: "d".repeat(64) },
  });
  if ((await must(`${label}_NEXT_MESSAGE`, next.round())).kind !== "final" || !next.sse().includes("done")) {
    fail(`${label}_NEXT_MESSAGE_NO_ANSWER`);
  }
}

/** The worker probes a row at most every 2 minutes; make the next probe due now. */
export const rearm = (db: Db, requestId: string) =>
  db.query("UPDATE request_finalize_journal SET ctx=ctx - 'boxStopProbeAfterMs' WHERE request_id=$1", [requestId]);

/** The first look that found the run gone was taken this much earlier. */
export const lookedEarlier = (db: Db, requestId: string, ms: number) =>
  db.query(
    `UPDATE request_finalize_journal SET ctx=jsonb_set(ctx,'{boxRunAbsent,atMs}',
     to_jsonb((ctx->'boxRunAbsent'->>'atMs')::bigint - $2::bigint)) WHERE request_id=$1`,
    [requestId, ms],
  );
