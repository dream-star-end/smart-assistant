import { useEffect, useMemo, useState } from "react";
import type { ProjectAsset, SessionSearchHit } from "../../lib/types";
import type { CommandPaletteProps } from "../CommandPalette";

export const PALETTE_SEARCH_DEBOUNCE_MS = 200;

type Results = { hits?: SessionSearchHit[]; assets?: ProjectAsset[] };

// A failed source is empty, not pending. A synchronous error must not prevent
// the other source from starting either.
async function searchOrEmpty<T>(load: () => Promise<T[]>): Promise<T[]> {
  try {
    return await load();
  } catch {
    return [];
  }
}

export function usePaletteSearch(q: string, props: CommandPaletteProps, assetLimit: number) {
  const { userId, currentProjectId, searchMessages, searchAssets } = props;
  const sessionId = props.activeSession?.id;
  // Identity, not just the term: hide previous results even before effect cleanup
  // on an account/route change or an A → B → A edit. Tab only filters locally.
  const request = useMemo(
    () => ({ q, userId, currentProjectId, sessionId, searchMessages, searchAssets, assetLimit }),
    [q, userId, currentProjectId, sessionId, searchMessages, searchAssets, assetLimit],
  );
  const [result, setResult] = useState<(Results & { request: typeof request }) | null>(null);

  useEffect(() => {
    const { q, searchMessages, searchAssets } = request;
    if (!q || (!searchMessages && !searchAssets)) {
      setResult(null);
      return;
    }
    const ac = new AbortController();
    const publish = (part: Results) => {
      if (ac.signal.aborted) return;
      setResult((prev) => ({ ...(prev?.request === request ? prev : { request }), ...part }));
    };
    const timer = window.setTimeout(() => {
      if (searchMessages) {
        void searchOrEmpty(() => searchMessages(q, ac.signal)).then((hits) => publish({ hits }));
      }
      if (searchAssets) {
        void searchOrEmpty(() => searchAssets(q, ac.signal, request.assetLimit))
          .then((assets) => publish({ assets }));
      }
    }, PALETTE_SEARCH_DEBOUNCE_MS);
    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [request]);

  const remote = result?.request === request ? result : null;
  const searching = Boolean(q && ((searchMessages && !remote?.hits) || (searchAssets && !remote?.assets)));
  // Empty responses can finish the busy indicator without re-ranking the local list.
  const hits = remote?.hits?.length ? remote.hits : undefined;
  const assets = remote?.assets?.length ? remote.assets : undefined;
  return { request, hits, assets, searching };
}
