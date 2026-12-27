import { api } from "./api";
import { identityIsCurrent, type ResolvedIdentity } from "./resolvedIdentity";
import type { AuthSession, SessionMeta } from "./types";

/**
 * Bridge only the workspace Suspense gap. Not a session cache: one shell,
 * one verified identity, a single consumer; never load message bodies or
 * mark a session read. A long download must not replay an old sidebar.
 */
export function createSessionListHandoff(auth: AuthSession, identity: ResolvedIdentity) {
  let pending: Promise<SessionMeta[]> | undefined;
  let settledAt: number | undefined;
  let consumed = false;
  return {
    start() {
      if (pending || consumed || !identityIsCurrent(identity, auth)) return;
      pending = api.listSessions(auth);
      // If the speculative read fails before mount, leave the normal initial
      // request intact. A rejection while in use follows the ordinary error UI.
      void pending.then(
        () => { settledAt = performance.now(); },
        () => { pending = undefined; },
      );
    },
    take(session: AuthSession, userId: string) {
      const request = pending;
      pending = undefined;
      consumed = true;
      if (!request || !identityIsCurrent(identity, session, userId)) return;
      if (settledAt !== undefined && performance.now() - settledAt > 2000) return;
      return { request, current: () => identityIsCurrent(identity, session, userId) };
    },
  };
}
export type SessionListHandoff = ReturnType<typeof createSessionListHandoff>;
