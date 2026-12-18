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
    } else {
      if (line !== "frame") throw Error();
      const png = await get(client,token);
      if (!process.stdout.write(Buffer.concat([png, Buffer.from("CLV1")]))) await once(process.stdout,"drain");
    }
  }
  client?.close();
}

if (require.main === module) main().catch(() => process.exit(2));
module.exports = {image};
