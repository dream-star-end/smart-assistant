import assert from "node:assert/strict";
import { describe, test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
  DesktopMuxSession,
  FLAG_FIN,
  FLAG_MORE,
  FRAME_HEADER_SIZE,
  MAX_FRAME_PAYLOAD,
  MAX_WS_CHUNK_RAW_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MuxProtocolError,
  MuxType,
  createMuxLoopbackPair,
  decodeFrames,
  encodeFrame,
  encodeJsonFrame,
  parseJsonPayload,
} from "../ws/desktopMux.js";
import { DESKTOP_REGISTER_WS_MAX_PAYLOAD } from "../ws/desktopRegister.js";

function drain(): Promise<void> {
  return new Promise((r) => setTimeout(r, 5));
}

describe("mux codec golden vectors", () => {
  test("OPEN_HTTP → RESPONSE_START → DATA → END", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master, { onHeartbeat: () => true });
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.OPEN_HTTP) {
          pair.desktop.send(encodeJsonFrame(MuxType.HTTP_RESPONSE_START, f.streamId, {
            status: 200,
            headers: [{ k: "content-type", v: "text/plain" }],
          }));
          pair.desktop.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, f.streamId, Buffer.from("pong", "utf8")));
          pair.desktop.send(encodeFrame(MuxType.HTTP_END, 0, f.streamId, Buffer.alloc(0)));
        }
      }
    });
    const res = await master.http({
      method: "POST",
      path: "/healthz",
      headers: {},
      body: "ping",
      deadlineMs: Date.now() + 2_000,
    }, 2_000);
    assert.equal(res.status, 200);
    assert.equal(res.bodyText, "pong");
    assert.equal(res.headers["content-type"], "text/plain");
    master.close();
  });

  test("DATA before RESPONSE_START is protocol error", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.OPEN_HTTP) {
          pair.desktop.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, f.streamId, Buffer.from("x")));
        }
      }
    });
    await assert.rejects(
      () => master.http({ method: "GET", path: "/", headers: {}, deadlineMs: Date.now() + 2_000 }, 2_000),
      (e: unknown) => e instanceof MuxProtocolError && e.code === "PROTOCOL",
    );
    master.close();
  });

  test("oversized declared payloadLen fails closed", () => {
    const hdr = Buffer.alloc(10);
    hdr.writeUInt8(MuxType.HTTP_DATA, 0);
    hdr.writeUInt8(0, 1);
    hdr.writeUInt32BE(1, 2);
    hdr.writeUInt32BE(MAX_FRAME_PAYLOAD + 1, 6);
    assert.throws(
      () => decodeFrames(hdr),
      (e: unknown) => e instanceof MuxProtocolError && e.code === "BODY_TOO_LARGE",
    );
  });

  test("unknown type fail-closed", async () => {
    const pair = createMuxLoopbackPair();
    let closed = false;
    const master = new DesktopMuxSession(pair.master, { onClose: () => { closed = true; } });
    pair.desktop.send(encodeFrame(0x99, 0, 1, Buffer.from("nope")));
    await drain();
    assert.equal(closed, true);
  });

  test("RESET_STREAM cancels waiter", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.OPEN_HTTP) {
          pair.desktop.send(encodeJsonFrame(MuxType.RESET_STREAM, f.streamId, { code: "CANCEL", message: "nope" }));
        }
      }
    });
    await assert.rejects(
      () => master.http({ method: "GET", path: "/", headers: {}, deadlineMs: Date.now() + 2_000 }, 2_000),
      (e: unknown) => e instanceof MuxProtocolError && e.code === "RESET_STREAM",
    );
    master.close();
  });

  test("fragmented DATA with FIN assembles body", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.OPEN_HTTP) {
          pair.desktop.send(encodeJsonFrame(MuxType.HTTP_RESPONSE_START, f.streamId, { status: 201, headers: [] }));
          pair.desktop.send(encodeFrame(MuxType.HTTP_DATA, 0, f.streamId, Buffer.from("ab")));
          pair.desktop.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, f.streamId, Buffer.from("cd")));
          pair.desktop.send(encodeFrame(MuxType.HTTP_END, 0, f.streamId));
        }
      }
    });
    const res = await master.http({ method: "GET", path: "/x", headers: {}, deadlineMs: Date.now() + 2_000 }, 2_000);
    assert.equal(res.status, 201);
    assert.equal(res.bodyText, "abcd");
    master.close();
  });

  test("oversized request body cleans the stream slot (W-03)", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    const { MAX_HTTP_BODY } = await import("../ws/desktopMux.js");
    await assert.rejects(
      () => master.http({
        method: "POST",
        path: "/",
        headers: {},
        body: Buffer.alloc(MAX_HTTP_BODY + 1),
        deadlineMs: Date.now() + 2_000,
      }, 2_000),
      (e: unknown) => e instanceof MuxProtocolError && e.code === "BODY_TOO_LARGE",
    );
    assert.equal(master.size, 0);
    master.close();
  });

  test("http timeout cleans the stream slot (W-03)", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    await assert.rejects(
      () => master.http({ method: "GET", path: "/", headers: {}, deadlineMs: Date.now() + 30 }, 30),
      (e: unknown) => e instanceof MuxProtocolError && e.code === "TRANSPORT_TIMEOUT_ERROR",
    );
    assert.equal(master.size, 0);
    master.close();
  });

  test("1000 HEARTBEAT frames produce a single in-flight hook query", async () => {
    const pair = createMuxLoopbackPair();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const master = new DesktopMuxSession(pair.master, {
      onHeartbeat: async () => {
        calls += 1;
        await gate;
        return true;
      },
    });
    for (let i = 0; i < 1000; i++) {
      pair.desktop.send(encodeJsonFrame(MuxType.HEARTBEAT, 0, { ts: i }));
    }
    await drain();
    assert.equal(calls, 1);
    release();
    await drain();
    master.close();
  });

  test("heartbeat hook rejection drops the tunnel and does not throw unhandled", async () => {
    const pair = createMuxLoopbackPair();
    let closed = false;
    const master = new DesktopMuxSession(pair.master, {
      onHeartbeat: async () => { throw new Error("pg down"); },
      onClose: () => { closed = true; },
    });
    pair.desktop.send(encodeJsonFrame(MuxType.HEARTBEAT, 0, { ts: 1 }));
    await drain();
    assert.equal(closed, true);
  });

  test("desktopRegister WebSocketServer maxPayload accommodates full 64KiB Mux payload + 10B header", async () => {
    assert.equal(DESKTOP_REGISTER_WS_MAX_PAYLOAD, MAX_FRAME_PAYLOAD + FRAME_HEADER_SIZE + 4096);
    assert.ok(DESKTOP_REGISTER_WS_MAX_PAYLOAD >= MAX_FRAME_PAYLOAD + FRAME_HEADER_SIZE);

    const wss = new WebSocketServer({ port: 0, maxPayload: DESKTOP_REGISTER_WS_MAX_PAYLOAD });
    const port = (wss.address() as { port: number }).port;
    const received = new Promise<Buffer>((resolve, reject) => {
      wss.once("connection", (ws) => {
        ws.once("message", (data) => resolve(Buffer.from(data as Buffer)));
        ws.once("error", reject);
      });
    });

    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("open", () => resolve());
        client.once("error", reject);
      });
      const fullPayload = Buffer.alloc(MAX_FRAME_PAYLOAD, 0x5a);
      const wireFrame = encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, fullPayload);
      assert.equal(wireFrame.length, MAX_FRAME_PAYLOAD + FRAME_HEADER_SIZE);
      client.send(wireFrame, { binary: true });

      const got = await received;
      assert.equal(got.length, MAX_FRAME_PAYLOAD + FRAME_HEADER_SIZE);
      const { frames, rest } = decodeFrames(got);
      assert.equal(rest.length, 0);
      assert.equal(frames.length, 1);
      assert.equal(frames[0]!.payload.length, MAX_FRAME_PAYLOAD);
      assert.deepEqual(frames[0]!.payload, fullPayload);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  test("small WS_DATA stays single-frame flags=0 byte-compatible with golden vector 11-ws-data", async () => {
    const pair = createMuxLoopbackPair();
    const wireFrames: Array<{ type: number; flags: number; streamId: number; payload: Buffer; raw: Buffer }> = [];
    pair.desktop.on("message", (raw) => {
      const buf = raw as Buffer;
      const { frames } = decodeFrames(buf);
      for (const f of frames) wireFrames.push({ ...f, raw: buf });
    });

    const master = new DesktopMuxSession(pair.master);
    const sock = master.openWs("/ws");
    await drain();
    sock.send(Buffer.from("hi", "utf8"), { binary: false });
    await drain();

    const wsDataFrames = wireFrames.filter((f) => f.type === MuxType.WS_DATA);
    assert.equal(wsDataFrames.length, 1);
    assert.equal(wsDataFrames[0]!.flags, 0);
    assert.deepEqual(parseJsonPayload(wsDataFrames[0]!.payload), { opcode: 1, data: "aGk=" });
    master.close();
  });

  test("bidirectional >49KB (120KiB) WS_DATA chunks with FLAG_MORE and reassembles lossless UTF-8 and binary", async () => {
    const pair = createMuxLoopbackPair();
    const desktopSeenFrames: Array<{ type: number; flags: number; streamId: number; payload: Buffer }> = [];
    const master = new DesktopMuxSession(pair.master);

    // Desktop side: record outgoing master WS_DATA frames and echo reassembled back via FLAG_MORE chunks
    const desktopAsm = new Map<number, { opcode: number; chunks: Buffer[] }>();
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        desktopSeenFrames.push(f);
        if (f.type === MuxType.WS_DATA) {
          assert.ok(f.payload.length <= MAX_FRAME_PAYLOAD);
          const obj = parseJsonPayload(f.payload);
          const chunk = Buffer.from(String(obj.data ?? ""), "base64");
          const opcode = obj.opcode === 2 ? 2 : 1;
          const cur = desktopAsm.get(f.streamId) ?? { opcode, chunks: [] };
          cur.chunks.push(chunk);
          if ((f.flags & FLAG_MORE) !== 0) {
            desktopAsm.set(f.streamId, cur);
          } else {
            desktopAsm.delete(f.streamId);
            const full = Buffer.concat(cur.chunks);
            for (let off = 0; off < full.length; off += MAX_WS_CHUNK_RAW_BYTES) {
              const end = Math.min(off + MAX_WS_CHUNK_RAW_BYTES, full.length);
              const more = end < full.length;
              pair.desktop.send(encodeJsonFrame(
                MuxType.WS_DATA,
                f.streamId,
                { opcode: cur.opcode, data: full.subarray(off, end).toString("base64") },
                more ? FLAG_MORE : 0,
              ));
            }
          }
        }
      }
    });

    const sock = master.openWs("/ws");
    const echoed: Array<{ data: Buffer; isBinary: boolean }> = [];
    sock.on("message", (data: Buffer, isBinary: boolean) => echoed.push({ data, isBinary }));
    await drain();

    // 120KiB+ multi-byte UTF-8 text crossing 44KiB chunk boundaries
    const bigText = "中文🔥测试-".repeat(12_000);
    const bigTextBuf = Buffer.from(bigText, "utf8");
    assert.ok(bigTextBuf.length > 120 * 1024);
    assert.ok(bigTextBuf.length <= MAX_WS_MESSAGE_BYTES);

    sock.send(bigTextBuf, { binary: false });
    await drain();

    const textWire = desktopSeenFrames.filter((f) => f.type === MuxType.WS_DATA);
    assert.ok(textWire.length >= 3, `expected >=3 chunks, got ${textWire.length}`);
    for (let i = 0; i < textWire.length - 1; i++) {
      assert.equal(textWire[i]!.flags, FLAG_MORE);
    }
    assert.equal(textWire.at(-1)!.flags, 0);
    assert.equal(echoed.length, 1);
    assert.equal(echoed[0]!.isBinary, false);
    assert.equal(echoed[0]!.data.toString("utf8"), bigText);

    // 120KiB binary payload
    const bigBin = Buffer.alloc(120 * 1024);
    for (let i = 0; i < bigBin.length; i++) bigBin[i] = i & 0xff;
    sock.send(bigBin, { binary: true });
    await drain();

    assert.equal(echoed.length, 2);
    assert.equal(echoed[1]!.isBinary, true);
    assert.deepEqual(echoed[1]!.data, bigBin);

    master.close();
  });

  test("hooks.maxFrameBytes enforces send and chunked receive limits without crashing tunnel", async () => {
    const pair = createMuxLoopbackPair();
    const peerResets: Array<{ streamId: number; code: string }> = [];
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.RESET_STREAM) {
          const obj = parseJsonPayload(f.payload);
          peerResets.push({ streamId: f.streamId, code: String(obj.code) });
        }
      }
    });

    const master = new DesktopMuxSession(pair.master, { maxFrameBytes: 1024 });

    // 1. Outbound oversized send resets only stream 1 and reports error to callback
    const sock1 = master.openWs("/ws");
    let sock1CloseCode = 0;
    sock1.on("close", (code: number) => { sock1CloseCode = code; });
    await drain();
    let sendErr: Error | undefined;
    sock1.send(Buffer.alloc(1025, 0x41), { binary: true }, (err) => { sendErr = err; });
    await drain();
    assert.ok(sendErr instanceof MuxProtocolError && sendErr.code === "BODY_TOO_LARGE");
    assert.equal(sock1CloseCode, 1009);
    assert.ok(peerResets.some((r) => r.streamId === 1 && r.code === "BODY_TOO_LARGE"));

    // 2. Inbound chunked WS_DATA exceeding 1024 resets only stream 3; tunnel stays healthy
    const sock2 = master.openWs("/ws");
    let sock2CloseCode = 0;
    const sock2Msgs: Buffer[] = [];
    sock2.on("message", (d: Buffer) => sock2Msgs.push(d));
    sock2.on("close", (code: number) => { sock2CloseCode = code; });
    await drain();
    pair.desktop.send(encodeJsonFrame(MuxType.WS_DATA, 3, { opcode: 1, data: Buffer.alloc(600, 0x61).toString("base64") }, FLAG_MORE));
    pair.desktop.send(encodeJsonFrame(MuxType.WS_DATA, 3, { opcode: 1, data: Buffer.alloc(600, 0x62).toString("base64") }, 0));
    await drain();
    assert.equal(sock2Msgs.length, 0);
    assert.equal(sock2CloseCode, 1009);
    assert.ok(peerResets.some((r) => r.streamId === 3 && r.code === "BODY_TOO_LARGE"));

    // 3. Stream 5 still works cleanly after previous stream aborts
    const sock3 = master.openWs("/ws");
    const sock3Msgs: string[] = [];
    sock3.on("message", (d: Buffer) => sock3Msgs.push(d.toString("utf8")));
    await drain();
    pair.desktop.send(encodeJsonFrame(MuxType.WS_DATA, 5, { opcode: 1, data: Buffer.from("alive", "utf8").toString("base64") }, 0));
    await drain();
    assert.deepEqual(sock3Msgs, ["alive"]);

    master.close();
  });

  test("WS_CLOSE and RESET_STREAM mid-assembly clear stream slot cleanly", async () => {
    const pair = createMuxLoopbackPair();
    const master = new DesktopMuxSession(pair.master);
    const sock1 = master.openWs("/ws");
    let closeCode = 0;
    let closeReason = "";
    sock1.on("close", (code: number, reason: Buffer) => {
      closeCode = code;
      closeReason = reason.toString("utf8");
    });
    await drain();
    pair.desktop.send(encodeJsonFrame(MuxType.WS_DATA, 1, { opcode: 1, data: Buffer.from("partial").toString("base64") }, FLAG_MORE));
    pair.desktop.send(encodeJsonFrame(MuxType.WS_CLOSE, 1, { code: 1009, reason: "message_too_large" }));
    await drain();
    assert.equal(closeCode, 1009);
    assert.equal(closeReason, "message_too_large");
    assert.equal(master.size, 0);

    const sock2 = master.openWs("/ws");
    let terminated = false;
    sock2.on("close", () => { terminated = true; });
    await drain();
    pair.desktop.send(encodeJsonFrame(MuxType.WS_DATA, 3, { opcode: 2, data: Buffer.from("part").toString("base64") }, FLAG_MORE));
    pair.desktop.send(encodeJsonFrame(MuxType.RESET_STREAM, 3, { code: "CANCEL", message: "aborted" }));
    await drain();
    assert.equal(terminated, true);
    assert.equal(master.size, 0);
    master.close();
  });
});
