/**
 * v3 file-proxy tunnel —— 从 raw TLS socket(`dialTunnelSocket` 返回)上手解 HTTP/1.x
 * 响应头。dialTunnelSocket 写完 request line + headers 后,我们读到的字节流就是裸
 * HTTP response,Node 没现成的 "feed bytes to a stream parser" API,只能手写一个
 * 极小的状态行 + headers 解析器。
 *
 * **范围**:只解到 `\r\n\r\n` 为止;之后的字节(可能是 body 起点)以 `leftover`
 * Buffer 回传,caller 决定怎么处理(file-proxy 直接 res.write(leftover) + 然后
 * socket.pipe(res);healthz probe 把 leftover 当 body 起点继续 readBodyCapped)。
 *
 * **为什么不复用 node:http 的内部 parser**:那是私有 API,签名跨版本变化,
 * 上线后维护成本高。代码不复杂,自己写更稳。
 *
 * **Hard caps**:
 *   - timeoutMs:整个 head 必须在此时间内读完(read inactivity 也算);超时 → null
 *   - maxHeaderBytes:防 attacker 灌爆 buffer;超 → null
 *
 * 不处理 response continuation。trailer 在 chunked decoder 里 skip,chunk
 * extension(`size;ext=v\r\n`)从 size 行解析时被 split(';')[0] 容忍。
 *
 * **历史**:之前 file-proxy 用 `socket.pipe(res)` 等容器 close 收尾,但 node-agent
 * tunnel 会剥 hop-by-hop header(包括 Connection: close),容器收不到关连接信号
 * → master 永远等不到 EOF。所以 file-proxy 改为按 Content-Length / chunked 边界
 * 主动 destroy socket(下面 pipeBodyByContentLength / pipeBodyChunked)。
 */

import type { Writable } from "node:stream";
import type { Socket } from "node:net";
import {
  readBodyByContentLength,
  readBodyCapped,
  readBodyChunked,
  readResponseHead,
  readTunnelFramedBody,
  type TunnelResponseHead,
} from "../compute-pool/tunnelHttpFraming.js";

export {
  readBodyByContentLength,
  readBodyCapped,
  readBodyChunked,
  readResponseHead,
  readTunnelFramedBody,
  type TunnelResponseHead,
};

/**
 * 接受 res 的鸭子类型 —— write/end/destroy/writableEnded + drain 事件订阅,
 * 兼容 node:http ServerResponse 和 stream.Writable / 测试 mock。
 *
 * `write` 返回 false = 内部 buffer 满,caller 应 socket.pause();等 'drain'
 * 事件再 resume。这是 Node stream 的 backpressure 协议,手写 pipe 必须遵守
 * 否则慢客户端会让 socket 继续读、ServerResponse 无限堆 buffer。
 */
export interface ResWritable {
  write(chunk: Buffer): boolean;
  end(): unknown;
  destroy?: (e?: Error) => void | Writable;
  writableEnded?: boolean;
  once?(event: "drain", listener: () => void): unknown;
  removeListener?(event: "drain", listener: () => void): unknown;
}

/**
 * 增量 pipe Content-Length-bounded body 到 res。读够 N 字节就主动 destroy socket
 * + res.end()(不等 close,避免被 node-agent hop-by-hop strip 卡死)。
 *
 * callbacks:
 *   - onDone(): body 写完(含正常 end),释放 inflight slot
 *   - onError(reason): body 阶段 error / 提前 close 等异常
 *
 * 不返 Promise —— caller 已经 writeHead 了,后续是 fire-and-forget,通过 callback
 * 拿生命周期信号。
 */
export function pipeBodyByContentLength(
  socket: Socket,
  initial: Buffer,
  res: ResWritable,
  expectedBytes: number,
  idleTimeoutMs: number,
  callbacks: { onDone: () => void; onError: (why: string) => void },
): void {
  if (expectedBytes < 0) {
    callbacks.onError("negative_expected_bytes");
    return;
  }
  let written = 0;
  let settled = false;
  let drainHandler: (() => void) | null = null;
  const cleanupSocket = (): void => {
    try { socket.removeListener("data", onData); } catch { /* */ }
    try { socket.removeListener("error", onErr); } catch { /* */ }
    try { socket.removeListener("close", onClose); } catch { /* */ }
    if (drainHandler && res.removeListener) {
      try { res.removeListener("drain", drainHandler); } catch { /* */ }
      drainHandler = null;
    }
  };
  const finishOk = (): void => {
    if (settled) return;
    settled = true;
    cleanupSocket();
    try { socket.destroy(); } catch { /* */ }
    if (!res.writableEnded) try { res.end(); } catch { /* */ }
    callbacks.onDone();
  };
  const finishErr = (why: string): void => {
    if (settled) return;
    settled = true;
    cleanupSocket();
    try { socket.destroy(); } catch { /* */ }
    if (!res.writableEnded && res.destroy) try { res.destroy(); } catch { /* */ }
    callbacks.onError(why);
  };
  // 写一段 chunk 到 res;若 res.write 返 false → 暂停 socket,挂 drain 后 resume
  const writeWithBackpressure = (slice: Buffer): boolean => {
    if (slice.length === 0) return true;
    let ok: boolean;
    try {
      ok = res.write(slice);
    } catch {
      finishErr("res_write");
      return false;
    }
    if (!ok && res.once) {
      try { socket.pause?.(); } catch { /* */ }
      if (!drainHandler) {
        drainHandler = (): void => {
          drainHandler = null;
          if (settled) return;
          try { socket.resume?.(); } catch { /* */ }
        };
        try { res.once("drain", drainHandler); } catch {
          drainHandler = null;
          // 兜底:本来就没法挂 drain → 直接 resume(行为退化为旧版)
          try { socket.resume?.(); } catch { /* */ }
        }
      }
    }
    return true;
  };
  // initial chunk(可能含全 body 或部分)
  if (initial.length > 0) {
    const slice = initial.length > expectedBytes ? initial.subarray(0, expectedBytes) : initial;
    if (!writeWithBackpressure(slice)) return;
    written += slice.length;
  }
  if (written >= expectedBytes) {
    finishOk();
    return;
  }
  socket.setTimeout?.(idleTimeoutMs, () => finishErr("idle_timeout"));
  const onErr = (): void => finishErr("socket_error");
  const onClose = (): void => {
    if (written < expectedBytes) finishErr("premature_close");
    else finishOk();
  };
  const onData = (chunk: Buffer): void => {
    if (settled) return;
    const remaining = expectedBytes - written;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    if (!writeWithBackpressure(slice)) return;
    written += slice.length;
    if (written >= expectedBytes) {
      finishOk();
    }
  };
  socket.on("data", onData);
  socket.on("error", onErr);
  socket.on("close", onClose);
}

/**
 * 增量 pipe chunked transfer-encoding body 到 res。每个 chunk 头 hex-len\r\n,
 * payload\r\n,直到 size=0 chunk(可选 trailer + \r\n\r\n)结束。
 *
 * 解到 0-chunk 即 finishOk;trailer 不解(我们的容器不发)。安全限制:单 chunk
 * size <= maxChunkBytes,累计 <= maxTotalBytes,超即 onError。
 */
export function pipeBodyChunked(
  socket: Socket,
  initial: Buffer,
  res: ResWritable,
  idleTimeoutMs: number,
  maxTotalBytes: number,
  callbacks: { onDone: () => void; onError: (why: string) => void },
): void {
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let totalBody = 0;
  let settled = false;
  let paused = false;
  let drainHandler: (() => void) | null = null;
  // 简单状态机:'size' 等 hex+\r\n,'data' 读 N+\r\n,'trailer' 读 \r\n
  type State = "size" | "data" | "trailer" | "done";
  let state: State = "size";
  let needData = 0;
  const cleanup = (): void => {
    try { socket.removeListener("data", onData); } catch { /* */ }
    try { socket.removeListener("error", onErr); } catch { /* */ }
    try { socket.removeListener("close", onClose); } catch { /* */ }
    if (drainHandler && res.removeListener) {
      try { res.removeListener("drain", drainHandler); } catch { /* */ }
      drainHandler = null;
    }
  };
  const finishOk = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    try { socket.destroy(); } catch { /* */ }
    if (!res.writableEnded) try { res.end(); } catch { /* */ }
    callbacks.onDone();
  };
  const finishErr = (why: string): void => {
    if (settled) return;
    settled = true;
    cleanup();
    try { socket.destroy(); } catch { /* */ }
    if (!res.writableEnded && res.destroy) try { res.destroy(); } catch { /* */ }
    callbacks.onError(why);
  };
  /**
   * 写一段 chunk 到 res;若 res.write 返 false → 暂停 socket(buf 也不再 drive)
   * 等 'drain' 后 resume,drain handler 再次调 drive() 把 buf 里残留的 byte 处理完。
   * 返回 true=可继续 drive,false=已 paused / 已 settled,drive 应停。
   */
  const writeWithBackpressure = (slice: Buffer): boolean => {
    if (slice.length === 0) return true;
    let ok: boolean;
    try {
      ok = res.write(slice);
    } catch {
      finishErr("res_write");
      return false;
    }
    if (!ok && res.once) {
      paused = true;
      try { socket.pause?.(); } catch { /* */ }
      if (!drainHandler) {
        drainHandler = (): void => {
          drainHandler = null;
          if (settled) return;
          paused = false;
          try { socket.resume?.(); } catch { /* */ }
          drive(); // 残留 buf 继续解
        };
        try { res.once("drain", drainHandler); } catch {
          drainHandler = null;
          paused = false;
          try { socket.resume?.(); } catch { /* */ }
        }
      }
      return false;
    }
    return true;
  };
  const drive = (): void => {
    while (!settled && !paused) {
      if (state === "size") {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) {
          if (buf.length > 32) { finishErr("chunk_size_too_long"); return; }
          return; // wait more
        }
        const sizeLine = buf.subarray(0, nl).toString("ascii");
        const sizeStr = sizeLine.split(";")[0]!.trim();
        const size = Number.parseInt(sizeStr, 16);
        if (!Number.isFinite(size) || size < 0) { finishErr("bad_chunk_size"); return; }
        buf = buf.subarray(nl + 2);
        if (size === 0) {
          state = "trailer";
          continue;
        }
        if (totalBody + size > maxTotalBytes) { finishErr("body_too_large"); return; }
        needData = size;
        state = "data";
        continue;
      }
      if (state === "data") {
        if (buf.length < needData + 2) {
          // partial:写出已缓存的部分,降低 buffer 占用,可能触发 backpressure
          if (needData > 0 && buf.length > 0) {
            const take = Math.min(needData, buf.length);
            const slice = buf.subarray(0, take);
            const cont = writeWithBackpressure(slice);
            // 不论 cont,buf 都要消费(数据已经入 res 内部 buffer)
            totalBody += take;
            needData -= take;
            buf = buf.subarray(take);
            if (!cont) return;
          }
          return; // wait more
        }
        // 全收齐了
        if (needData > 0) {
          const slice = buf.subarray(0, needData);
          const cont = writeWithBackpressure(slice);
          totalBody += needData;
          buf = buf.subarray(needData);
          needData = 0;
          if (!cont) return;
        }
        // 期待 \r\n
        if (buf[0] !== 0x0d || buf[1] !== 0x0a) { finishErr("missing_chunk_crlf"); return; }
        buf = buf.subarray(2);
        state = "size";
        continue;
      }
      if (state === "trailer") {
        // 等 \r\n(末尾空行)。trailer header 有就 skip 一行 + 继续。
        if (buf.length < 2) return;
        if (buf[0] === 0x0d && buf[1] === 0x0a) {
          state = "done";
          finishOk();
          return;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) {
          if (buf.length > 1024) { finishErr("trailer_too_long"); return; }
          return;
        }
        buf = buf.subarray(nl + 2);
        continue;
      }
      return; // done
    }
  };
  const onErr = (): void => finishErr("socket_error");
  const onClose = (): void => { if (state !== "done") finishErr("premature_close"); };
  const onData = (chunk: Buffer): void => {
    if (settled) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    drive();
  };
  socket.setTimeout?.(idleTimeoutMs, () => finishErr("idle_timeout"));
  socket.on("data", onData);
  socket.on("error", onErr);
  socket.on("close", onClose);
  if (initial.length > 0) {
    buf = initial;
    drive();
  }
}
