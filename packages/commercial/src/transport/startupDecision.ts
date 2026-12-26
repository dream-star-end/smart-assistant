import { createConnection } from "node:net"
import type { BootRequest } from "../agent-sandbox/v3supervisor/hostMoveProof.js"

// Only the wire exchange. Socket ownership, deployment state, signature and
// freshness are all checked by the boot coordinator, not by this transport.
export async function readStartupDecision(
  path: string, request: BootRequest,
): Promise<{ body: string; signature: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path })
    const timer = setTimeout(() => socket.destroy(new Error("move authority unavailable")), 45_000)
    const chunks: Buffer[] = []
    let total = 0
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"))
    socket.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > 8192) socket.destroy(new Error("oversize startup decision"))
      else chunks.push(chunk)
    })
    socket.on("error", reject)
    socket.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }
      catch { reject(new Error("invalid startup response")) }
    })
    socket.on("close", () => {
      clearTimeout(timer)
      reject(new Error("move authority disconnected"))
    })
  })
}
