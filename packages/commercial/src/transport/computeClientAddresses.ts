import { isIP } from "node:net";

/** Master RPC and egress present the same client certificate. Its IP SANs
 * are literal addresses in the configured order, never DNS names or ports. */
export function computeClientAddresses(
  ipRaw: string,
  warn: (...values: string[]) => void = (...values) => console.warn(...values),
): string[] {
  const seen = new Set<string>();
  const ipSans: string[] = [];
  for (const part of ipRaw.split(",")) {
    const s = part.trim();
    if (!s) continue;
    if (!isIP(s)) {
      warn(
        "[certAuthority] ignoring non-IP value in OPENCLAUDE_MASTER_CERT_IP_SANS:",
        s,
      );
      continue;
    }
    if (seen.has(s)) continue;
    seen.add(s);
    ipSans.push(s);
  }
  if (ipRaw.trim().length > 0 && ipSans.length === 0) {
    warn(
      "[certAuthority] OPENCLAUDE_MASTER_CERT_IP_SANS had entries but none valid; cert will have only URI SAN",
    );
  }
  return ipSans;
}
