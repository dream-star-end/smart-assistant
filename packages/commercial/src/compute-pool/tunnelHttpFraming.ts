/**
 * Low-level HTTP/1.x response head & framed body readers for raw node-agent tunnel sockets.
 *
 * Layer: compute-pool (L3), shared downward by `app-container` (L4) and `interface-http` (L5)
 * so remote healthz probes, file/API proxies, and two-phase runtime-recycle drain/retire
 * handshakes all decode `Content-Length` and `Transfer-Encoding: chunked` identically.
 */

import type { Socket } from "node:net";

export type TunnelReadableSocket = Pick<
  Socket,
  "on" | "removeListener"
> & {
  destroy?: (error?: Error) => unknown;
};

export interface TunnelResponseHead {
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
  leftover: Buffer;
}

function toBufferChunk(chunk: Buffer | string): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
}

/** Parse `"HTTP/1.1 200 OK\r\nHeader: val"` into status + lowercase header map. */
function parseHttpResponseHeadText(text: string): Omit<TunnelResponseHead, "leftover"> | null {
  const lines = text.split("\r\n");
  const statusLine = lines[0] ?? "";
  const m = /^HTTP\/\d\.\d (\d{3})(?: (.*))?$/.exec(statusLine);
  if (!m) return null;
  const statusCode = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(statusCode)) return null;
  const statusText = m[2] ?? "";

  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln === "") continue;
    const colon = ln.indexOf(":");
    if (colon <= 0) continue;
    const name = ln.slice(0, colon).trim().toLowerCase();
    const value = ln.slice(colon + 1).trim();
    if (!name) continue;
    headers[name] = headers[name] !== undefined ? `${headers[name]}, ${value}` : value;
  }
  return { statusCode, statusText, headers };
}

/** Read only the `HTTP/1.x NNN ...\r\n` status line when caller does not inspect headers/body. */
export function readTunnelStatusLineOnly(
  socket: TunnelReadableSocket,
  timeoutMs: number,
  maxLineBytes = 4 * 1024,
): Promise<number | null> {
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(code);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const onErr = (): void => finish(null);
    const onClose = (): void => finish(null);
    const onData = (chunk: Buffer | string): void => {
      buf += toBufferChunk(chunk).toString("utf8");
      if (buf.length > maxLineBytes) {
        finish(null);
        return;
      }
      const nl = buf.indexOf("\r\n");
      if (nl < 0) return;
      const m = /^HTTP\/\d\.\d (\d{3})(?: .*)?$/.exec(buf.slice(0, nl));
      finish(m ? Number.parseInt(m[1]!, 10) : null);
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
  });
}

/** Read up to `\r\n\r\n`, returning parsed status/headers plus any initial body `leftover`. */
export function readResponseHead(
  socket: Socket,
  timeoutMs: number,
  maxHeaderBytes = 64 * 1024,
): Promise<TunnelResponseHead | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (v: TunnelResponseHead | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const onErr = (): void => finish(null);
    const onClose = (): void => finish(null);
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = toBufferChunk(rawChunk);
      chunks.push(chunk);
      total += chunk.length;
      if (total > maxHeaderBytes) {
        finish(null);
        return;
      }
      const buf = Buffer.concat(chunks, total);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const headPart = buf.subarray(0, sep).toString("utf8");
      const leftover = buf.subarray(sep + 4);
      const parsed = parseHttpResponseHeadText(headPart);
      finish(parsed === null ? null : { ...parsed, leftover });
    };

    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
  });
}

/** Read exact `expectedBytes` body by `Content-Length`, returning `null` on premature close/timeout. */
export function readBodyByContentLength(
  socket: Socket,
  initial: Buffer,
  expectedBytes: number,
  timeoutMs: number,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    if (expectedBytes < 0) {
      resolve(null);
      return;
    }
    let written = 0;
    const parts: Buffer[] = [];
    if (initial.length > 0) {
      const slice = initial.length > expectedBytes ? initial.subarray(0, expectedBytes) : initial;
      parts.push(slice);
      written = slice.length;
    }
    if (written >= expectedBytes) {
      resolve(Buffer.concat(parts, written));
      return;
    }
    let settled = false;
    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (v: Buffer | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const onErr = (): void => finish(null);
    const onClose = (): void => finish(null);
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = toBufferChunk(rawChunk);
      const remaining = expectedBytes - written;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      parts.push(slice);
      written += slice.length;
      if (written >= expectedBytes) {
        finish(Buffer.concat(parts, written));
      }
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
  });
}

interface ChunkedDecodeMachine {
  buf: Buffer;
  out: Buffer[];
  outBytes: number;
  state: "size" | "data" | "crlf-after-data" | "trailer" | "done";
  dataRemaining: number;
}

function stepChunkSizeState(
  m: ChunkedDecodeMachine,
  maxBytes: number,
): "advanced" | "need_more" | "error" {
  const idx = m.buf.indexOf("\r\n");
  if (idx < 0) return m.buf.length > 64 ? "error" : "need_more";
  const line = m.buf.subarray(0, idx).toString("utf8");
  m.buf = m.buf.subarray(idx + 2);
  const semi = line.indexOf(";");
  const sizeHex = (semi >= 0 ? line.slice(0, semi) : line).trim();
  if (!/^[0-9a-fA-F]+$/.test(sizeHex)) return "error";
  const sz = Number.parseInt(sizeHex, 16);
  if (!Number.isFinite(sz) || sz < 0) return "error";
  if (sz === 0) {
    m.state = "trailer";
    return "advanced";
  }
  if (m.outBytes + sz > maxBytes) return "error";
  m.dataRemaining = sz;
  m.state = "data";
  return "advanced";
}

function advanceChunkedMachine(
  m: ChunkedDecodeMachine,
  maxBytes: number,
): "need_more" | "done" | "error" {
  while (m.state !== "done") {
    if (m.state === "size") {
      const s = stepChunkSizeState(m, maxBytes);
      if (s !== "advanced") return s;
      continue;
    }
    if (m.state === "data") {
      if (m.buf.length === 0) return "need_more";
      const take = Math.min(m.dataRemaining, m.buf.length);
      m.out.push(m.buf.subarray(0, take));
      m.outBytes += take;
      m.buf = m.buf.subarray(take);
      m.dataRemaining -= take;
      if (m.dataRemaining === 0) m.state = "crlf-after-data";
      continue;
    }
    if (m.state === "crlf-after-data") {
      if (m.buf.length < 2) return "need_more";
      if (m.buf[0] !== 0x0d || m.buf[1] !== 0x0a) return "error";
      m.buf = m.buf.subarray(2);
      m.state = "size";
      continue;
    }
    if (m.buf.length < 2) return "need_more";
    if (m.buf[0] === 0x0d && m.buf[1] === 0x0a) {
      m.state = "done";
      return "done";
    }
    const idx = m.buf.indexOf("\r\n");
    if (idx < 0) return m.buf.length > 1024 ? "error" : "need_more";
    m.buf = m.buf.subarray(idx + 2);
  }
  return "done";
}

/** Decode `Transfer-Encoding: chunked` body up to terminating `0\r\n...\r\n`, returning `null` if truncated. */
export function readBodyChunked(
  socket: Socket,
  initial: Buffer,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const machine: ChunkedDecodeMachine = {
      buf: initial.length > 0 ? Buffer.from(initial) : Buffer.alloc(0),
      out: [],
      outBytes: 0,
      state: "size",
      dataRemaining: 0,
    };
    let settled = false;
    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (v: Buffer | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const drive = (): void => {
      if (settled) return;
      const step = advanceChunkedMachine(machine, maxBytes);
      if (step === "done") finish(Buffer.concat(machine.out, machine.outBytes));
      else if (step === "error") finish(null);
    };
    const onErr = (): void => finish(null);
    const onClose = (): void => finish(null);
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = toBufferChunk(rawChunk);
      machine.buf = machine.buf.length === 0 ? chunk : Buffer.concat([machine.buf, chunk]);
      drive();
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
    drive();
  });
}

/** Fallback EOF-delimited body reader up to `maxBytes` when neither CL nor chunked header is present. */
export function readBodyCapped(
  socket: Socket,
  initial: Buffer,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let total = initial.length;
    if (total > maxBytes) {
      resolve(null);
      return;
    }
    const parts: Buffer[] = initial.length > 0 ? [initial] : [];
    let settled = false;
    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("end", onEnd); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (v: Buffer | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const onErr = (): void => finish(null);
    const onEnd = (): void => finish(Buffer.concat(parts, total));
    const onClose = (): void => finish(Buffer.concat(parts, total));
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = toBufferChunk(rawChunk);
      total += chunk.length;
      if (total > maxBytes) {
        finish(null);
        return;
      }
      parts.push(chunk);
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("end", onEnd);
    socket.on("close", onClose);
  });
}

/** Read framed HTTP response body according to `Content-Length` or `Transfer-Encoding: chunked`. */
export async function readTunnelFramedBody(
  socket: Socket,
  head: TunnelResponseHead,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer | null> {
  const clRaw = head.headers["content-length"];
  const teRaw = head.headers["transfer-encoding"];
  if (clRaw !== undefined) {
    const cl = Number.parseInt(clRaw, 10);
    if (!Number.isFinite(cl) || cl < 0 || cl > maxBytes) return null;
    return readBodyByContentLength(socket, head.leftover, cl, timeoutMs);
  }
  if (typeof teRaw === "string" && teRaw.toLowerCase().includes("chunked")) {
    return readBodyChunked(socket, head.leftover, timeoutMs, maxBytes);
  }
  return readBodyCapped(socket, head.leftover, timeoutMs, maxBytes);
}

export interface TunnelCompleteHttpResponse {
  head: Omit<TunnelResponseHead, "leftover">;
  body: Buffer | null;
}

type SinglePassBodyState =
  | { kind: "cl"; expected: number; parts: Buffer[]; written: number }
  | { kind: "chunked"; machine: ChunkedDecodeMachine }
  | { kind: "eof"; parts: Buffer[]; written: number };

function initSinglePassBodyState(
  head: TunnelResponseHead,
  maxBytes: number,
): SinglePassBodyState | "invalid" {
  const clRaw = head.headers["content-length"];
  const teRaw = head.headers["transfer-encoding"];
  if (clRaw !== undefined) {
    const cl = Number.parseInt(clRaw, 10);
    if (!Number.isFinite(cl) || cl < 0 || cl > maxBytes) return "invalid";
    const initSlice = head.leftover.length > cl ? head.leftover.subarray(0, cl) : head.leftover;
    return {
      kind: "cl",
      expected: cl,
      parts: initSlice.length > 0 ? [initSlice] : [],
      written: initSlice.length,
    };
  }
  if (typeof teRaw === "string" && teRaw.toLowerCase().includes("chunked")) {
    return {
      kind: "chunked",
      machine: {
        buf: head.leftover.length > 0 ? Buffer.from(head.leftover) : Buffer.alloc(0),
        out: [],
        outBytes: 0,
        state: "size",
        dataRemaining: 0,
      },
    };
  }
  if (head.leftover.length > maxBytes) return "invalid";
  return {
    kind: "eof",
    parts: head.leftover.length > 0 ? [head.leftover] : [],
    written: head.leftover.length,
  };
}

function feedSinglePassBody(
  state: SinglePassBodyState,
  chunk: Buffer | null,
  maxBytes: number,
): Buffer | "need_more" | "error" {
  if (state.kind === "cl") {
    if (chunk && chunk.length > 0) {
      const rem = state.expected - state.written;
      const slice = chunk.length > rem ? chunk.subarray(0, rem) : chunk;
      state.parts.push(slice);
      state.written += slice.length;
    }
    return state.written >= state.expected ? Buffer.concat(state.parts, state.written) : "need_more";
  }
  if (state.kind === "chunked") {
    if (chunk && chunk.length > 0) {
      state.machine.buf =
        state.machine.buf.length === 0 ? chunk : Buffer.concat([state.machine.buf, chunk]);
    }
    const step = advanceChunkedMachine(state.machine, maxBytes);
    if (step === "done") return Buffer.concat(state.machine.out, state.machine.outBytes);
    return step;
  }
  if (chunk && chunk.length > 0) {
    if (state.written + chunk.length > maxBytes) return "error";
    state.parts.push(chunk);
    state.written += chunk.length;
  }
  return "need_more";
}

/**
 * Single-listener HTTP/1.x head + framed body reader (zero microtask listener gap between
 * `\r\n\r\n` and subsequent body chunks on synchronous or pipelined tunnel streams).
 */
export function readTunnelHttpResponse(
  socket: TunnelReadableSocket,
  timeoutMs: number,
  maxBytes: number,
  shouldReadBody: (head: Omit<TunnelResponseHead, "leftover">) => boolean,
): Promise<TunnelCompleteHttpResponse | null> {
  return new Promise((resolve) => {
    const headChunks: Buffer[] = [];
    let headTotal = 0;
    let parsedHead: Omit<TunnelResponseHead, "leftover"> | null = null;
    let bodyState: SinglePassBodyState | null = null;
    let settled = false;

    const cleanup = (): void => {
      try { socket.removeListener("data", onData); } catch { /* */ }
      try { socket.removeListener("error", onErr); } catch { /* */ }
      try { socket.removeListener("end", onEnd); } catch { /* */ }
      try { socket.removeListener("close", onClose); } catch { /* */ }
      clearTimeout(timer);
    };
    const finish = (v: TunnelCompleteHttpResponse | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    const timer = setTimeout(
      () => finish(parsedHead ? { head: parsedHead, body: null } : null),
      timeoutMs,
    );
    const onErr = (): void => finish(parsedHead ? { head: parsedHead, body: null } : null);
    const onEnd = (): void => {
      if (parsedHead && bodyState?.kind === "eof") {
        finish({ head: parsedHead, body: Buffer.concat(bodyState.parts, bodyState.written) });
      } else {
        finish(parsedHead ? { head: parsedHead, body: null } : null);
      }
    };
    const onClose = (): void => onEnd();
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = toBufferChunk(rawChunk);
      if (!parsedHead) {
        headChunks.push(chunk);
        headTotal += chunk.length;
        if (headTotal > maxBytes) {
          finish(null);
          return;
        }
        const buf = Buffer.concat(headChunks, headTotal);
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const head = parseHttpResponseHeadText(buf.subarray(0, sep).toString("utf8"));
        if (!head) {
          finish(null);
          return;
        }
        parsedHead = head;
        if (!shouldReadBody(head)) {
          finish({ head, body: null });
          return;
        }
        const init = initSinglePassBodyState({ ...head, leftover: buf.subarray(sep + 4) }, maxBytes);
        if (init === "invalid") {
          finish({ head, body: null });
          return;
        }
        bodyState = init;
        const initialStep = feedSinglePassBody(bodyState, null, maxBytes);
        if (initialStep === "error") finish({ head, body: null });
        else if (initialStep !== "need_more") finish({ head, body: initialStep });
        return;
      }
      if (!bodyState) return;
      const step = feedSinglePassBody(bodyState, chunk, maxBytes);
      if (step === "error") finish({ head: parsedHead, body: null });
      else if (step !== "need_more") finish({ head: parsedHead, body: step });
    };

    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("end", onEnd);
    socket.on("close", onClose);
  });
}
