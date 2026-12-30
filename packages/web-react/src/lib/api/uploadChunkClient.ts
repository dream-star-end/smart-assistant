/**
 * Loaded only after a file exceeds the 100MiB single-shot cap.
 * PUT is addressed by (owner, uploadId, index). A lost acknowledgement
 * requires a status read, not a blind replay of the bytes or the final POST.
 */
import type { AuthSession } from "../types";
import { ApiError, AuthEpochStaleError, assertAuthResponseCurrent, callWithRefresh, parseRetryAfter, sleep, throwApi } from "./http";
import { fetchWithExecutionGuard } from "./browserTransport";
import { sendUploadBody } from "./uploadTransport";
import { MAX_UPLOAD_FILE_BYTES, UPLOAD_CHUNK_BYTES, uploadFileLimitMessage } from "@openclaude/protocol/uploadLimits";
import { uploadChunkCount, uploadChunkLength } from "@openclaude/protocol/uploadChunkSizing";

type UploadResult = { url: string; digest?: string; size?: number; mimeType?: string };
type UploadOpts = { maxRetries?: number; signal?: AbortSignal; onProgress?: (sent: number, total: number) => void };
type Request = (make: (token: string) => Promise<Response>) => Promise<Response>;
type Stage = "status" | "chunk" | "init" | "complete";
type Layout = { uploadId: string; chunkBytes: number; chunkCount: number; received: number[] };

function retryable(stage: Stage, error: unknown): boolean {
  if (stage === "complete") return false;
  // Only an explicit refusal before the gateway creates an upload is safe.
  if (stage === "init") return error instanceof ApiError && error.status === 503 && error.code === "upload_not_started";
  if (error instanceof ApiError) return [429, 502, 503, 504].includes(error.status);
  return error instanceof TypeError; // Network failures from fetch/XHR.
}

function delayMs(response: Response | undefined, attempt: number): number {
  const header = response?.headers.get("retry-after");
  const seconds = response ? parseRetryAfter(response) : undefined;
  const floor = seconds !== undefined ? seconds * 1000 : header ? Date.parse(header) - Date.now() : 0;
  const backoff = Math.min(8_000, 500 * 2 ** attempt);
  return Math.max(Number.isFinite(floor) ? floor : 0, backoff) + Math.floor(Math.random() * 250);
}

function uploadTransport(a: AuthSession, signal: AbortSignal, retries = 5) {
  const epoch = a.snapshot().epoch;
  const retryLimit = Number.isSafeInteger(retries) ? Math.max(0, retries) : 5;
  // Both lanes share one backoff allowance per file. Slow byte transfers
  // themselves do not consume it. Never shorten a server's Retry-After.
  let waitLeft = 60_000;
  let pausedUntil = 0;
  const current = () => !signal.aborted && a.snapshot().epoch === epoch;
  const check = () => {
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    if (a.snapshot().epoch !== epoch) throw new AuthEpochStaleError();
  };

  async function run<T>(stage: Stage, execute: (request: Request, retry: boolean) => Promise<T>): Promise<T> {
    let response: Response | undefined;
    const request: Request = async (make) => {
      check();
      // A sibling may extend the pause while we sleep.
      while (pausedUntil > Date.now()) {
        await sleep(pausedUntil - Date.now(), signal);
        check();
      }
      response = undefined;
      response = await callWithRefresh(a, (token) => {
        check();
        return make(token);
      });
      check();
      assertAuthResponseCurrent(response);
      if (!response.ok) return throwApi(response);
      return response;
    };
    for (let attempt = 0; ; attempt++) {
      check();
      try {
        const result = await execute(request, attempt > 0);
        check(); // The response body can finish after a switch of identity.
        return result;
      } catch (error) {
        check();
        if (attempt >= retryLimit || !retryable(stage, error)) throw error;
        const wait = delayMs(response, attempt);
        if (wait > waitLeft) throw error;
        waitLeft -= wait;
        pausedUntil = Math.max(pausedUntil, Date.now() + wait);
      }
    }
  }
  return { signal, run, current, check };
}

type Transport = ReturnType<typeof uploadTransport>;

function validateLayout(layout: Layout, size: number): Layout {
  if (!/^[a-f0-9]{32}$/.test(layout.uploadId) || !Number.isSafeInteger(layout.chunkBytes) ||
      uploadChunkCount(size, layout.chunkBytes) !== layout.chunkCount ||
      !Array.isArray(layout.received) ||
      layout.received.some((index) => !Number.isInteger(index) || index < 0 || index >= layout.chunkCount)) {
    throw new Error("invalid upload metadata");
  }
  return layout;
}

async function status(request: Request, uploadId: string, size: number, signal: AbortSignal): Promise<Layout> {
  const res = await request((token) => fetchWithExecutionGuard(`/api/uploads/${uploadId}`, {
    method: "GET",
    cache: "no-store",
    credentials: "include",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    signal,
  }));
  const state = (await res.json()) as Layout & { size: number };
  if (!state || state.uploadId !== uploadId || state.size !== size) throw new Error("upload session changed");
  return validateLayout(state, size);
}

async function startUpload(file: File, transport: Transport, storageKey: string): Promise<Layout> {
  let saved: string | null = null;
  try {
    saved = sessionStorage.getItem(storageKey);
  } catch { /* storage unavailable */ }
  const { signal, run } = transport;
  if (saved && /^[a-f0-9]{32}$/.test(saved)) {
    const resumeId = saved;
    try {
      return await run("status", (request) => status(request, resumeId, file.size, signal));
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }
  const init = await run("init", async (request) => {
    const res = await request((token) => fetchWithExecutionGuard("/api/uploads/init", {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        filename: file.name || "file",
        size: file.size,
        mimeType: file.type || "application/octet-stream",
      }),
      signal,
    }));
    const data = (await res.json()) as Partial<Layout>;
    const chunkBytes = data.chunkBytes ?? UPLOAD_CHUNK_BYTES;
    return validateLayout({
      uploadId: data.uploadId ?? "",
      chunkBytes,
      chunkCount: data.chunkCount ?? uploadChunkCount(file.size, chunkBytes),
      received: [],
    }, file.size);
  });
  transport.check();
  try {
    sessionStorage.setItem(storageKey, init.uploadId);
  } catch { /* storage unavailable */ }
  return init;
}

async function sendParts(file: File, layout: Layout, transport: Transport, progress: UploadOpts["onProgress"]) {
  const { uploadId, chunkBytes, chunkCount, received } = layout;
  const { signal, run, current, check } = transport;
  const highWater = new Array<number>(chunkCount).fill(0);
  let sent = 0;
  if (!received.length && current()) progress?.(0, file.size);
  function report(index: number, bytes: number) {
    if (!progress || !current() || bytes <= highWater[index]!) return;
    sent += bytes - highWater[index]!;
    highWater[index] = bytes;
    progress(sent, file.size);
  }
  for (const i of received) report(i, uploadChunkLength(file.size, i, chunkBytes));
  const done = new Set(received);
  let next = 0;
  async function worker() {
    while (next < chunkCount) {
      check();
      const index = next++;
      if (done.has(index)) continue;
      const length = uploadChunkLength(file.size, index, chunkBytes);
      const start = index * chunkBytes;
      const body = file.slice(start, start + length);
      await run("chunk", async (request, retry) => {
        if (retry) {
          const state = await status(request, uploadId, file.size, signal);
          if (state.chunkBytes !== chunkBytes) throw new Error("upload layout changed");
          if (state.received.includes(index)) return;
        }
        await request((token) => sendUploadBody(
          `/api/uploads/${uploadId}/chunks/${index}`,
          {
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
            body,
            signal,
          },
          progress ? (loaded) => report(index, loaded) : undefined,
        ));
      });
      report(index, length);
    }
  }
  // Only slice the two in-flight parts. Committed chunks and retries never
  // count twice, even when the second worker finishes ahead of the first.
  await Promise.all([worker(), worker()]);
}

export async function uploadChunkedFile(a: AuthSession, file: File, opts?: UploadOpts): Promise<UploadResult> {
  if (file.size > MAX_UPLOAD_FILE_BYTES) throw new Error(uploadFileLimitMessage(file.size));
  const storageKey = `oc-upload:${file.name}:${file.size}:${file.lastModified}`;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (opts?.signal?.aborted) cancel();
  else opts?.signal?.addEventListener("abort", cancel, { once: true });
  const transport = uploadTransport(a, controller.signal, opts?.maxRetries);
  try {
    const layout = await startUpload(file, transport, storageKey);
    await sendParts(file, layout, transport, opts?.onProgress);
    const result = await transport.run("complete", async (request) => {
      const res = await request((token) => fetchWithExecutionGuard(`/api/uploads/${layout.uploadId}/complete`, {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: controller.signal,
      }));
      return (await res.json()) as UploadResult;
    });
    transport.check();
    try {
      if (sessionStorage.getItem(storageKey) === layout.uploadId) sessionStorage.removeItem(storageKey);
    } catch { /* storage unavailable */ }
    return result;
  } catch (error) {
    cancel(); // Interrupt the sibling's request or backoff too.
    throw error;
  } finally {
    opts?.signal?.removeEventListener("abort", cancel);
  }
}
