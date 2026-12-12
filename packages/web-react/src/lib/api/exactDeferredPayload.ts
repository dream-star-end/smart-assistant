import type { AuthSession, TapeRecordPayload } from "../types";
import { AuthEpochStaleError, bearerHeaders, fetchWithExecutionGuard } from "./http";

/** Resolve immutable metadata with a one-byte Range GET, then assemble the exact JSON via lazy range loader. */
export async function getExactDeferredPayload(
  a: AuthSession,
  url: string,
  signal?: AbortSignal,
): Promise<TapeRecordPayload> {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
  const startEpoch = a.snapshot().epoch;
  const { getExactDeferredPayloadImpl } = await import("./deferredPayloadImpl");
  if (a.snapshot().epoch !== startEpoch) throw new AuthEpochStaleError();
  return getExactDeferredPayloadImpl(
    a,
    (token, range, s) =>
      fetchWithExecutionGuard(url, {
        credentials: "include",
        headers: { ...bearerHeaders(token), Range: range },
        signal: s,
      }),
    signal,
  );
}
