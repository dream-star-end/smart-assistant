"use strict";
// One authorized gesture on the private 720x1560 AVD. Credentials stay on stdin.
// The caller checks ownership, KVM, app focus, viewer lease and displayed frame.
const http2 = require("node:http2");
const TOUCH = "/android.emulation.control.EmulatorController/sendTouch";
const KEY = "/android.emulation.control.EmulatorController/sendKey";

async function input() {
  let raw = "";
  for await (const part of process.stdin) {
    if (part.length > 8192 || raw.length + part.length > 8192) throw Error();
    raw += part.toString("latin1");
  }
  if (raw.endsWith("\n")) raw = raw.slice(0,-1);
  if (/[^\x20-\x7e\t]/.test(raw)) throw Error();
  const data = JSON.parse(raw);
  if (!data || Object.keys(data).sort().join() !== "op,points,port,token") throw Error();
  const {port,token,op,points} = data;
  const count = op === "tap" ? 2 : op === "swipe" ? 4 : op === "back" ? 0 : -1;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      typeof token !== "string" || !/^[!-~]{16,1024}$/.test(token) ||
      !Array.isArray(points) || points.length !== count ||
      !points.every((p,i) => Number.isInteger(p) && p >= 0 && p < (i%2 ? 1560 : 720))) throw Error();
  return data;
}

// Bounded positive int32 fields fit in two protobuf varint bytes.
function touch(x,y,down) {
  const enc = n => n < 128 ? [n] : [(n & 127) | 128, n >> 7];
  const finger = [8,...enc(x),16,...enc(y),24,1,32,...enc(down ? 512 : 0)];
  return Buffer.from([10,finger.length,...finger]); // TouchEvent.touches[0]
}

async function send(client,token,path,body,deadline) {
  const ms = Math.min(500,Math.floor(deadline-performance.now()));
  if (ms < 1) throw Error();
  const req = client.request({
    ":method":"POST", ":path":path, "content-type":"application/grpc",
    "te":"trailers", "authorization":"Bearer " + token,
  });
  const timer = setTimeout(() => req.destroy(Error()),ms);
  try {
    let ok = false, status, size = 0;
    req.on("response", h => { ok = h[":status"] === 200 && h["grpc-status"] === undefined; });
    req.on("trailers", h => { status = h["grpc-status"]; });
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length,1);
    req.end(Buffer.concat([header,body]));
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 5 || chunk.some(byte => byte !== 0)) throw Error();
    }
    if (!ok || status !== "0" || size !== 5) throw Error();
  } finally {
    clearTimeout(timer);
    req.destroy();
  }
}

async function main(deadline) {
  const {port,token,op,points} = await input();
  if (performance.now() >= deadline) throw Error();
  const client = http2.connect("http://127.0.0.1:" + port);
  client.on("error", () => client.destroy());
  try {
    if (op === "back") {
      // KeyboardEvent: eventType = keypress, key = GoBack.
      await send(client,token,KEY,Buffer.from([16,2,34,6,...Buffer.from("GoBack")]),deadline);
      return;
    }
    const [x0,y0,x1,y1] = points;
    let x = x0, y = y0;
    const start = performance.now();
    try {
      await send(client,token,TOUCH,touch(x,y,true),deadline);
      for (let step=1; step <= 14; step++) {
        const due = start + (op === "tap" ? 40 : step*25);
        const wait = Math.ceil(due-performance.now());
        if (wait > 0) await new Promise(resolve => setTimeout(resolve,wait));
        if (op === "tap") break;
        x = Math.round(x0 + (x1-x0)*step/14);
        y = Math.round(y0 + (y1-y0)*step/14);
        await send(client,token,TOUCH,touch(x,y,true),deadline);
      }
    } finally {
      // Even a failed response may have applied the press. Reserve time
      // for exactly one release at the last point; never replay an input.
      await send(client,token,TOUCH,touch(x,y,false),deadline+600);
    }
  } finally {
    client.destroy();
  }
}

if (require.main === module) {
  const watchdog = setTimeout(() => process.exit(2),3000);
  main(performance.now()+2200).then(() => {
    clearTimeout(watchdog);
    process.stdout.write("ok\n");
  }, () => process.exit(2));
}
