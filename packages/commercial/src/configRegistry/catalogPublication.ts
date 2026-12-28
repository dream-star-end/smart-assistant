import type { ModelCatalogCache } from "../billing/modelCatalog.js";

/** Read-only live binding. Only the catalog owner publishes a fully rebuilt,
 * listening cache, and clears it before shutdown. In-flight starts stay private. */
export let publishedCatalog: ModelCatalogCache | null = null;

export function publishCatalog(cache: ModelCatalogCache | null): void {
  publishedCatalog = cache;
}

export function peekModelCatalogCache(): ModelCatalogCache | null {
  return publishedCatalog;
}
