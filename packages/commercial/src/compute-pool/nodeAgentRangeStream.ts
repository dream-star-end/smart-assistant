/**
 * Bounded range-streaming & client-cancellation helpers for `nodeAgentClient.streamFileTo` (`OCV5-928` B2-b).
 */
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface NodeAgentByteRange {
  readonly start: number;
  readonly end: number;
}

export function isNodeAgentExplicitDenialError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    readonly name?: unknown;
    readonly httpStatus?: unknown;
    readonly statusCode?: unknown;
    readonly reason?: unknown;
  };
  if (
    e.name === "AgentAuthError" ||
    e.name === "MediaAccessDeniedError" ||
    e.name === "CertVerifyError"
  ) {
    return true;
  }
  if (e.name === "HostNotServiceableError" && e.reason === "revoked") {
    return true;
  }
  const st = typeof e.httpStatus === "number" ? e.httpStatus : e.statusCode;
  return st === 400 || st === 401 || st === 403;
}

export function buildNodeAgentGetPathAndHeaders(
  remotePath: string,
  headers: OutgoingHttpHeaders,
  range?: NodeAgentByteRange,
): string {
  const basePath = `/files?path=${encodeURIComponent(remotePath)}`;
  if (!range) return basePath;
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.end < range.start
  ) {
    throw new Error("NODE_AGENT_RANGE_INVALID");
  }
  const length = range.end - range.start + 1;
  headers.range = `bytes=${range.start}-${range.end}`;
  return `${basePath}&offset=${range.start}&length=${length}`;
}

export function bindStreamClientCancelCleanup(
  dest: NodeJS.WritableStream,
  req: ClientRequest,
): () => void {
  const onCancel = () => {
    if (!req.destroyed) req.destroy();
  };
  dest.once("close", onCancel);
  return () => {
    dest.removeListener("close", onCancel);
  };
}

function resolveExpectedWindowBytes(
  res: IncomingMessage,
  range: NodeAgentByteRange,
  isPartialUpstream: boolean,
): number {
  const requested = range.end - range.start + 1;
  const contentRange = res.headers["content-range"];
  if (typeof contentRange === "string") {
    const m = /^bytes\s+(\d+)-(\d+)\//.exec(contentRange.trim());
    if (m) {
      const span = Number(m[2]) - Number(m[1]) + 1;
      if (Number.isSafeInteger(span) && span > 0) return Math.min(requested, span);
    }
  }
  const rawLen = res.headers["content-length"];
  const parsedLen = typeof rawLen === "string" ? Number(rawLen) : Number.NaN;
  if (Number.isSafeInteger(parsedLen) && parsedLen >= 0) {
    if (isPartialUpstream && parsedLen > 0) return Math.min(requested, parsedLen);
    if (!isPartialUpstream && parsedLen > range.start) {
      return Math.min(requested, parsedLen - range.start);
    }
  }
  return requested;
}

function pumpUpstreamWindowIntoRelay(
  res: IncomingMessage,
  relay: PassThrough,
  skipBytes: number,
  expectedBytes: number,
): () => number {
  let skipped = 0;
  let emitted = 0;
  let windowDone = false;
  let failed = false;

  const stopUpstream = () => {
    res.pause();
    res.removeListener("data", onData);
    if (!res.destroyed) res.destroy();
  };
  const failRelay = (err: Error) => {
    if (windowDone || failed) return;
    failed = true;
    if (!relay.destroyed) relay.destroy(err);
  };
  const onData = (raw: Buffer | string) => {
    if (windowDone || failed || relay.destroyed) return;
    let buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (skipped < skipBytes) {
      const cut = Math.min(buf.length, skipBytes - skipped);
      skipped += cut;
      buf = buf.subarray(cut);
    }
    if (buf.length === 0) return;
    const rem = expectedBytes - emitted;
    const slice = buf.length > rem ? buf.subarray(0, rem) : buf;
    emitted += slice.length;
    if (emitted >= expectedBytes) {
      windowDone = true;
      relay.end(slice);
      queueMicrotask(stopUpstream);
      return;
    }
    if (!relay.write(slice)) res.pause();
  };

  relay.on("drain", () => {
    if (!windowDone && !failed && !res.destroyed) res.resume();
  });
  relay.once("close", () => {
    if (!res.destroyed) res.destroy();
  });
  res.on("data", onData);
  res.once("error", (err) => failRelay(err instanceof Error ? err : new Error(String(err))));
  res.once("end", () => {
    if (windowDone || failed) return;
    if (emitted < expectedBytes) {
      failRelay(new Error(`NODE_AGENT_RANGE_TRUNCATED:${emitted}/${expectedBytes}`));
      return;
    }
    windowDone = true;
    relay.end();
  });
  res.once("close", () => {
    if (!windowDone && !failed) {
      failRelay(new Error("NODE_AGENT_UPSTREAM_PREMATURE_CLOSE"));
    }
  });
  res.resume();
  return () => emitted;
}

export function pipeNodeAgentGetResponse(
  res: IncomingMessage,
  dest: NodeJS.WritableStream,
  range: NodeAgentByteRange | undefined,
  finish: (err: Error | null, value?: "ok") => void,
): void {
  if (!range) {
    res.resume();
    pipeline(res, dest).then(
      () => finish(null, "ok"),
      (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))),
    );
    return;
  }
  const isPartialUpstream =
    res.statusCode === 206 || typeof res.headers["content-range"] === "string";
  const skipBytes = isPartialUpstream ? 0 : range.start;
  const expectedBytes = resolveExpectedWindowBytes(res, range, isPartialUpstream);
  const relay = new PassThrough();
  const downPromise = pipeline(relay, dest);
  const getEmitted = pumpUpstreamWindowIntoRelay(res, relay, skipBytes, expectedBytes);
  downPromise.then(
    () => {
      const actual = getEmitted();
      if (actual !== expectedBytes) {
        finish(new Error(`NODE_AGENT_RANGE_DELIVERY_MISMATCH:${actual}/${expectedBytes}`));
        return;
      }
      finish(null, "ok");
    },
    (err: unknown) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    },
  );
}
