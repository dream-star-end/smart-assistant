import type { AuthSession, TapeRecordPayload } from "../types";
import { assertAuthResponseCurrent, callWithRefresh, throwApi } from "./http";

export type DeferredPayloadRangeRequester = (
  token: string,
  range: string,
  signal?: AbortSignal,
) => Promise<Response>;

function decodeCanonicalBase64urlUtf8(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error("invalid immutable deferred payload record id encoding");
  }
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary = "";
  try {
    binary = atob(padded);
  } catch {
    throw new Error("invalid immutable deferred payload record id encoding");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  let decoded = "";
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("invalid immutable deferred payload record id encoding");
  }
  const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  if (canonical !== value) {
    throw new Error("invalid immutable deferred payload record id encoding");
  }
  return decoded;
}

function immutableRecordIdFromHeaders(headers: Headers): string {
  const encoded = headers.get("x-openclaude-record-id-base64url");
  if (encoded !== null) return decodeCanonicalBase64urlUtf8(encoded);
  return headers.get("x-openclaude-record-id") ?? "";
}

function isIdentityEncoding(res: Response): boolean {
  const encoding = res.headers.get("content-encoding")?.toLowerCase();
  return res.status === 206 && (encoding === undefined || encoding === "identity");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
}

type ProbeMetadata = {
  totalBytes: number;
  contentSha256: string;
  recordId: string;
  role: string;
  firstByte: number;
};

function isValidProbeMeta(totalBytes: number, sha256: string, recordId: string, role: string): boolean {
  return (
    Number.isSafeInteger(totalBytes) &&
    totalBytes >= 1 &&
    /^[a-f0-9]{64}$/.test(sha256) &&
    recordId.length > 0 &&
    role.length > 0
  );
}

async function probeDeferredPayload(
  a: AuthSession,
  requestRange: DeferredPayloadRangeRequester,
  signal?: AbortSignal,
): Promise<ProbeMetadata> {
  const probe = await callWithRefresh(a, (token) => requestRange(token, "bytes=0-0", signal));
  assertAuthResponseCurrent(probe);
  if (!probe.ok) await throwApi(probe);
  const rangeMatch = /^bytes 0-0\/([1-9][0-9]*)$/.exec(probe.headers.get("content-range") ?? "");
  const totalBytes = rangeMatch ? Number(rangeMatch[1]) : Number.NaN;
  const contentSha256 = probe.headers.get("x-openclaude-content-sha256") ?? "";
  const recordId = immutableRecordIdFromHeaders(probe.headers);
  const role = probe.headers.get("x-openclaude-record-role") ?? "";
  if (!isIdentityEncoding(probe) || !isValidProbeMeta(totalBytes, contentSha256, recordId, role)) {
    void probe.body?.cancel().catch(() => {});
    throw new Error("invalid immutable deferred payload metadata");
  }
  const probeBytes = new Uint8Array(await probe.arrayBuffer());
  assertAuthResponseCurrent(probe);
  if (probeBytes.byteLength !== 1) {
    throw new Error("invalid immutable deferred payload probe length");
  }
  throwIfAborted(signal);
  return { totalBytes, contentSha256, recordId, role, firstByte: probeBytes[0]! };
}

function matchesRangeMeta(res: Response, offset: number, end: number, meta: ProbeMetadata): boolean {
  return (
    isIdentityEncoding(res) &&
    res.headers.get("content-range") === `bytes ${offset}-${end}/${meta.totalBytes}` &&
    res.headers.get("x-openclaude-content-sha256") === meta.contentSha256 &&
    immutableRecordIdFromHeaders(res.headers) === meta.recordId &&
    res.headers.get("x-openclaude-record-role") === meta.role
  );
}

async function fetchDeferredRangeChunk(
  a: AuthSession,
  requestRange: DeferredPayloadRangeRequester,
  offset: number,
  end: number,
  meta: ProbeMetadata,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const res = await callWithRefresh(a, (token) => requestRange(token, `bytes=${offset}-${end}`, signal));
  assertAuthResponseCurrent(res);
  if (!res.ok) await throwApi(res);
  if (!matchesRangeMeta(res, offset, end, meta)) {
    void res.body?.cancel().catch(() => {});
    throw new Error("immutable deferred payload range identity mismatch");
  }
  const chunk = new Uint8Array(await res.arrayBuffer());
  assertAuthResponseCurrent(res);
  if (chunk.byteLength !== end - offset + 1) {
    throw new Error("immutable deferred payload range length mismatch");
  }
  throwIfAborted(signal);
  return chunk;
}

export async function getExactDeferredPayloadImpl(
  a: AuthSession,
  requestRange: DeferredPayloadRangeRequester,
  signal?: AbortSignal,
): Promise<TapeRecordPayload> {
  const meta = await probeDeferredPayload(a, requestRange, signal);
  const target = new Uint8Array(meta.totalBytes);
  target[0] = meta.firstByte;
  const quantum = 1024 * 1024;
  for (let offset = 1; offset < meta.totalBytes; offset += quantum) {
    throwIfAborted(signal);
    const end = Math.min(meta.totalBytes, offset + quantum) - 1;
    const chunk = await fetchDeferredRangeChunk(a, requestRange, offset, end, meta, signal);
    target.set(chunk, offset);
  }
  return {
    bytes: target.buffer,
    contentSha256: meta.contentSha256,
    recordId: meta.recordId,
    role: meta.role,
  };
}
