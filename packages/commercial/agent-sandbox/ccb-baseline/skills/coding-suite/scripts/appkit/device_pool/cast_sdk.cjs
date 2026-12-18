"use strict";
// Fixed loopback RPC from the Android SDK emulator_controller.proto.
// No general RPC, command arguments, token in argv, file access or network fallback.
const http2 = require("node:http2");
const {once} = require("node:events");
const LIMIT = 4 * 1024 * 1024 + 4096;

function image(data) {
  if (data.length < 5 || data[0] || data.readUInt32BE(1) !== data.length - 5) throw Error();
  let i = 5, result;
  function integer() {
    let x = 0;
    for (let b = 0; b < 10 && i < data.length; b++) {
      const byte = data[i++];
      x += (byte & 127) * (2 ** (7*b));
      if (byte < 128) return x;
    }
    throw Error();
  }
  while (i < data.length) {
    const key = integer();
    if (!Number.isSafeInteger(key) || key < 8) throw Error();
    switch (key % 8) {
      case 0: integer(); break;
      case 1: i += 8; break;
      case 2: {
        const n = integer();
        if (n > data.length-i) throw Error();
        if (key === 34) { // Image.image, field 4
          if (result || !n || n > LIMIT - 4096) throw Error();
          result = data.subarray(i, i+n);
        }
        i += n;
        break;
      }
      case 5: i += 4; break;
      default: throw Error();
    }
  }
  if (i !== data.length || !result) throw Error();
  return result;
}

async function get(client, token) {
  const req = client.request({
    ":method":"POST", ":path":"/android.emulation.control.EmulatorController/getScreenshot",
    "content-type":"application/grpc", "te":"trailers", "authorization":"Bearer " + token,
  });
  let status, ok = false;
  req.on("response", h => { ok = h[":status"] === 200; });
  req.on("trailers", h => { status = h["grpc-status"]; });
  req.setTimeout(6000, () => req.destroy(Error()));
  req.end(Buffer.alloc(5)); // Default ImageFormat = PNG, display 0, original size.
  const chunks = [];
  let n = 0;
  for await (const chunk of req) {
    if ((n += chunk.length) > LIMIT) throw Error();
    chunks.push(chunk);
  }
  if (!ok || status !== "0") throw Error();
  return image(Buffer.concat(chunks));
}

// gRPC over HTTP/2 has no message/chunk alignment. Keep one bounded partial
// message; consume multiple coalesced messages without treating them as a PNG.
async function* messages(source) {
  const header = Buffer.alloc(5);
  let frame, used = 0;
  for await (const data of source) {
    let i = 0;
    while (i < data.length) {
      if (!frame) {
        const n = Math.min(5-used, data.length-i);
        data.copy(header, used, i, i+n);
        i += n; used += n;
        if (used < 5) continue;
        const size = header.readUInt32BE(1);
        if (header[0] || size < 1 || size > LIMIT-5) throw Error();
        frame = Buffer.allocUnsafe(size+5);
        header.copy(frame);
      }
      const n = Math.min(frame.length-used, data.length-i);
      data.copy(frame, used, i, i+n);
      i += n; used += n;
      if (used === frame.length) {
        const png = image(frame);
        used = 0; frame = undefined;
        yield png;
      }
    }
  }
  if (used) throw Error();
}

async function continuous(client,token,fps) {
  const stream = client.request({
    ":method":"POST", ":path":"/android.emulation.control.EmulatorController/streamScreenshot",
    "content-type":"application/grpc", "te":"trailers", "authorization":"Bearer "+token,
  });
  stream.on("response", headers => { if (headers[":status"] !== 200) stream.destroy(Error()); });
  stream.end(Buffer.alloc(5));
  let last = -Infinity, previous, probe = false, writing = false;
  async function send(png) {
    const now = performance.now();
    if (writing || now-last < 1000/fps-1 || (previous?.equals(png) && now-last < 950)) return;
    writing = true;
    previous = png; last = now;
    if (!process.stdout.write(Buffer.concat([png,Buffer.from("CLV1")]))) await once(process.stdout, "drain");
    writing = false;
  }
  // streamScreenshot is event driven. On a stationary page request one real
  // fresh screenshot for liveness instead of replaying an old image.
  const timer = setInterval(async () => {
    if (probe || writing || performance.now()-last < 1000) return;
    probe = true;
    try {
      const before = last;
      const png = await get(client,token);
      if (last === before) await send(png);
    } catch { process.exit(2); }
    finally { probe = false; }
  }, 250);
  try {
    for await (const png of messages(stream)) await send(png);
    throw Error(); // No silent downgrade after the SDK closes this stream.
  } finally {
    clearInterval(timer);
    client.destroy();
  }
}

async function main() {
  const input = require("node:readline").createInterface({input:process.stdin});
  let client, token;
  for await (const line of input) {
    if (!client) {
      const conf = JSON.parse(line);
      if (!Number.isInteger(conf.port) || conf.port < 1024 || conf.port > 65535 ||
          typeof conf.token !== "string" || !/^[A-Za-z0-9_+=./-]{16,1024}$/.test(conf.token)) throw Error();
      token = conf.token;
      client = http2.connect("http://127.0.0.1:" + conf.port);
      client.on("error", () => process.exit(2));
      if (conf.fps) {
        if (!Number.isInteger(conf.fps) || conf.fps < 4 || conf.fps > 24) throw Error();
        await continuous(client,token,conf.fps);
      }
    } else {
      if (line !== "frame") throw Error();
      const png = await get(client,token);
      if (!process.stdout.write(Buffer.concat([png, Buffer.from("CLV1")]))) await once(process.stdout,"drain");
    }
  }
  client?.close();
}

if (require.main === module) main().catch(() => process.exit(2));
module.exports = {image,messages};
