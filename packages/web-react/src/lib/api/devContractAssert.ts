/**
 * DEV/test-only REST response contract assertion (OCV5-1151 / P1-3).
 *
 * Loaded exclusively through a dynamic `import()` guarded by
 * `import.meta.env.DEV || import.meta.env.MODE === "test"` in `api/http.ts`, so Vite's dead-code
 * elimination drops both this module and `@sinclair/typebox` from every production chunk
 * (production bundle delta: 0 B). It never throws: drift is surfaced via `console.warn` and the
 * in-memory `contractViolations` list, so a stale backend can't break a dev session.
 *
 * Uses `Value.Check` (interpreter, no `new Function`) so it is CSP-safe even in dev servers.
 */
import { HTTP_REST_CONTRACTS } from "@openclaude/protocol/httpContracts";
import { Value } from "@sinclair/typebox/value";

export type ContractViolation = {
  url: string;
  status: number;
  candidates: string[];
  issues: { path: string; message: string }[];
};

/** Most recent violations (bounded), exposed for tests and the DevTools console. */
export const contractViolations: ContractViolation[] = [];
const MAX_VIOLATIONS = 50;

type RouteMatcher = { key: string; re: RegExp };

let matchers: RouteMatcher[] | null = null;

function buildMatchers(): RouteMatcher[] {
  return Object.entries(HTTP_REST_CONTRACTS).map(([key, def]) => ({
    key,
    re: new RegExp(`^${def.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z_]+/g, "[^/]+")}$`),
  }));
}

/** Contract keys whose path template matches `pathname` (a path can carry several methods). */
export function contractKeysForPath(pathname: string): string[] {
  matchers ??= buildMatchers();
  const hits = matchers.filter((m) => m.re.test(pathname));
  // Literal paths win over templated ones: `/api/sessions/list` must not be judged by `/api/sessions/:id`.
  const literal = hits.filter((m) => !HTTP_REST_CONTRACTS[m.key]!.path.includes(":"));
  return (literal.length > 0 ? literal : hits).map((m) => m.key);
}

/**
 * Assert that `body` (a 2xx JSON response of `url`) satisfies at least one registered contract
 * response for that path. `Response` carries no method, so every method on the path is a
 * candidate — a mismatch against *all* of them is reported. Unregistered paths are ignored.
 */
export function assertResponseContract(url: string, status: number, body: unknown): ContractViolation | null {
  let pathname: string;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    return null;
  }
  const keys = contractKeysForPath(pathname);
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (Value.Check(HTTP_REST_CONTRACTS[key]!.response, body)) return null;
  }
  const first = HTTP_REST_CONTRACTS[keys[0]!]!.response;
  const violation: ContractViolation = {
    url: pathname,
    status,
    candidates: keys,
    issues: [...Value.Errors(first, body)]
      .slice(0, 6)
      .map((e) => ({ path: e.path || "/", message: e.message })),
  };
  contractViolations.push(violation);
  if (contractViolations.length > MAX_VIOLATIONS) contractViolations.shift();
  console.warn("[contract] response drift", violation);
  return violation;
}
