import type { TapeRecordPayload } from "../types";
import type { ChatMessage } from "./model";

export type TapePayloadExpectation = {
  recordId: string;
  role: string;
  /** Legacy rows obtain this from the payload HEAD handshake. */
  contentSha256?: string;
};

export type TapeDecodeReply =
  | { ok: true; contentSha256: string; records: Array<Record<string, unknown>> }
  | { ok: false; error: string };

/** 最小 AbortSignal 形状（DOM / RN / Node 均结构兼容）。 */
export type AbortSignalLike = { readonly aborted: boolean };

/**
 * 宿主注入的字节解码器：Web = Worker/主线程 `decodeTapePayload`（crypto.subtle + gunzip）；
 * Native 自带实现。client-core 只负责身份/哈希/记录数的纯校验。
 */
export type TapePayloadDecoder = (bytes: ArrayBuffer, signal?: AbortSignalLike) => Promise<TapeDecodeReply>;

let hostDecoder: TapePayloadDecoder | null = null;

export function setTapePayloadDecoder(decoder: TapePayloadDecoder | null): void {
  hostDecoder = decoder;
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignalLike): void {
  if (signal?.aborted) throw abortError();
}

/** Verify response headers, exact payload hash and logical record identities. */
export async function parseTapeRecordPayload(
  payload: TapeRecordPayload,
  expected: TapePayloadExpectation,
  signal?: AbortSignalLike,
): Promise<ChatMessage[]> {
  throwIfAborted(signal);
  if (
    payload.recordId !== expected.recordId ||
    payload.role !== expected.role ||
    !/^[a-f0-9]{64}$/.test(payload.contentSha256) ||
    (expected.contentSha256 !== undefined && payload.contentSha256 !== expected.contentSha256)
  ) {
    throw new Error("tape payload response identity mismatch");
  }
  if (!hostDecoder) throw new Error("tape payload decoder is not installed");
  const decoded = await hostDecoder(payload.bytes, signal);
  throwIfAborted(signal);
  if (!decoded.ok) throw new Error(decoded.error);
  if (
    decoded.contentSha256 !== payload.contentSha256 ||
    (expected.contentSha256 !== undefined && decoded.contentSha256 !== expected.contentSha256)
  ) {
    throw new Error("tape payload content hash mismatch");
  }
  if (decoded.records.length === 0) throw new Error("tape payload contains no logical record");
  if (decoded.records.length === 1) {
    const record = decoded.records[0]!;
    if (record.id !== expected.recordId || record.role !== expected.role) {
      throw new Error("tape payload record identity mismatch");
    }
  }
  return decoded.records as ChatMessage[];
}
