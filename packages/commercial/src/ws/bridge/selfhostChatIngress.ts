import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { verifyAccess } from "../../auth/jwt.js";

export interface ChatIngress {
  slot: "A" | "B";
  directory: string;
  helper: string;
}

export function selfhostChatIngress(selfhost: boolean, slot?: string): ChatIngress | undefined {
  if (!selfhost || (slot !== "A" && slot !== "B")) return;
  return {
    slot,
    directory: "/run/openclaude-v5-selfhost-chat",
    helper: join(process.cwd(), "scripts/lib/selfhost-chat-fd.py"),
  };
}

// Only new, explicitly negotiated browser sockets can be handed off. The original
// server owns the connection until spawn succeeds. After that it must not read,
// write (including an HTTP error), or attempt to admit the same socket locally.
export async function transferChatSocket(
  cfg: ChatIngress, req: IncomingMessage, socket: Duplex, head: Buffer, secret: string | Uint8Array,
): Promise<boolean> {
  const key = req.headers["sec-websocket-key"];
  const protocols = req.headers["sec-websocket-protocol"]?.split(",").map(x => x.trim());
  if (req.url !== "/ws/user-chat-bridge?ingress=1" || req.method !== "GET" ||
      !(socket instanceof Socket) || socket.remoteAddress !== "127.0.0.1" ||
      socket.localAddress !== "127.0.0.1" || head.length || req.headers.upgrade?.toLowerCase() !== "websocket" ||
      req.headers["sec-websocket-version"] !== "13" || typeof key !== "string" || !/^[\w+/]{22}==$/.test(key) ||
      protocols?.length !== 2 || protocols[0] !== "bearer" || !/^[\w.-]{1,4096}$/.test(protocols[1]!)) return false;
  const token = protocols[1]!;
  const ua = (req.headers["user-agent"] ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 512);
  const claims = await verifyAccess(token, secret);
  if (claims.sub !== "3" || claims.role !== "admin") return false;
  const marker = await lstat(join(cfg.directory, "accepting"));
  const endpoint = await lstat(join(cfg.directory, "handoff.sock"));
  if (!marker.isFile() || !endpoint.isSocket() || !process.getuid ||
      [marker, endpoint].some(s => s.uid !== process.getuid!() || (s.mode & 0o077) !== 0) ||
      socket.destroyed || socket.readableLength !== 0) return false;

  // The private receiver gets no cookie, arbitrary URL, forwarded IP or role.
  // fd 1 carries the accepted TCP socket; the credential only travels on stdin.
  const preface = [
    "GET /ws/user-chat-bridge HTTP/1.1", "Host: localhost", "Connection: Upgrade",
    "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: " + key,
    "Sec-WebSocket-Protocol: bearer, " + token, "User-Agent: " + ua, "", "",
  ].join("\r\n");
  const child = spawn("/usr/bin/python3", ["-IS", cfg.helper, "submit", cfg.directory], {
    env: {}, stdio: ["pipe", socket, "ignore"], timeout: 3000,
  });
  return new Promise(resolve => {
    child.stdin?.on("error", () => { /* child exit owns transfer failure */ });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      socket.destroy();
      child.stdin?.end(preface);
      resolve(true);
    });
  });
}
