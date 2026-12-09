/**
 * Web 宿主绑定：把 Worker / 主线程 tape 解码器注入 client-core 的 `parseTapeRecordPayload`
 * （OCV5-1167）。校验逻辑在 `@openclaude/client-core/chat/tapePayload`。
 */
import {
  type TapeDecodeReply,
  setTapePayloadDecoder,
} from "@openclaude/client-core/chat/tapePayload";
import { decodeTapePayload } from "../tapePayloadCore";

export { parseTapeRecordPayload } from "@openclaude/client-core/chat/tapePayload";
export type { TapePayloadExpectation } from "@openclaude/client-core/chat/tapePayload";

const WORKER_PARSE_THRESHOLD_BYTES = 256 * 1024;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
}

async function parseOffMainThread(bytes: ArrayBuffer, signal?: AbortSignal): Promise<TapeDecodeReply> {
  throwIfAborted(signal);
  if (typeof Worker === "undefined" || bytes.byteLength < WORKER_PARSE_THRESHOLD_BYTES) {
    try {
      const decoded = await decodeTapePayload(bytes);
      throwIfAborted(signal);
      return { ok: true, ...decoded };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return new Promise<TapeDecodeReply>((resolve, reject) => {
    const worker = new Worker(new URL("../../workers/tapePayloadWorker.ts", import.meta.url), {
      type: "module",
    });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      worker.terminate();
      cleanup();
      reject(new DOMException("aborted", "AbortError"));
    };
    worker.onmessage = (event: MessageEvent<TapeDecodeReply>) => {
      worker.terminate();
      cleanup();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      worker.terminate();
      cleanup();
      resolve({ ok: false, error: event.message || "tape payload worker failed" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage({ bytes }, [bytes]);
  });
}

setTapePayloadDecoder((bytes, signal) => parseOffMainThread(bytes, signal as AbortSignal | undefined));
