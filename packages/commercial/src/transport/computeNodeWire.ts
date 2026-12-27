/** Node-agent wire policy shared by RPC, range streams, tunnels and bootstrap.
 * The caller owns the pinned agent identity check and all response handling. */
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { request } from "node:https";
import { connect } from "node:tls";

interface MasterTls {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
}

function nodeTlsOptions(host: string, port: number, master: MasterTls) {
  return {
    host,
    port,
    ca: master.ca,
    cert: master.cert,
    key: master.key,
    rejectUnauthorized: true,
    // Agents use SPIFFE URI SAN, not DNS/IP SAN. RPC and tunnel callers must
    // verify agent identity and the expected fingerprint before using a result.
    checkServerIdentity: () => undefined,
    servername: "node-agent",
  };
}

export function openNodeTls(host: string, port: number, master: MasterTls) {
  return connect(nodeTlsOptions(host, port, master));
}

/** One connection per request. Reusing sockets can lose the peer certificate
 * on subsequent requests and break per-response identity verification. */
export function requestNodeAgent(
  target: { host: string; agentPort: number },
  master: MasterTls,
  options: {
    path: string;
    method: "GET" | "POST" | "PUT" | "DELETE";
    headers: OutgoingHttpHeaders;
    timeout: number;
  },
  receive: (response: IncomingMessage) => void,
) {
  return request({
    ...nodeTlsOptions(target.host, target.agentPort, master),
    method: options.method,
    path: options.path,
    headers: options.headers,
    timeout: options.timeout,
    agent: false,
  }, receive);
}
