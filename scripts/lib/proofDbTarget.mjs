// Proof jobs use distinct DATABASEs, but PostgreSQL's lock table is cluster-wide.
// Check the external target before ANY connection or fallback (including CI's
// 55432 -> 5432 mapping). Never retarget supplied credentials to a different server.
export function vetDsn(raw) {
  if (!raw) return { error: "proof DSN missing" };
  if (/[?#]/.test(raw)) return { error: "proof DSN has options" };
  try {
    if (/[\s\\]/.test(raw)) return { error: "proof DSN unparsable" };
    const url = new URL(raw);
    if (!["postgres:", "postgresql:"].includes(url.protocol)) return { error: "proof DSN scheme" };
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return { error: "proof DSN not loopback" };
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!/^[A-Za-z0-9_]+_test$/.test(database) || database.length > 63) {
      return { error: "proof DSN is not a *_test database" };
    }
    // Other isolated development/test servers (and the hang fixture) use
    // explicit non-default ports. 0/omitted could fall through to pg defaults.
    const port = Number(url.port);
    if (!port || port === 5432) {
      return { error: "proof DSN needs a dedicated test port (use 55432 for octest); default/5432 refused" };
    }
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (!user || !password || /[\x00-\x1f]/.test(user + password)) return { error: "proof DSN incomplete" };
    return { host: url.hostname === "[::1]" ? "::1" : "127.0.0.1", port, user, password, database };
  } catch {
    // A URL parsing exception may include the original secret-bearing input.
    return { error: "proof DSN unparsable" };
  }
}
