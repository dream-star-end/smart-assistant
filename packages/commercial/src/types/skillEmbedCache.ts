/**
 * Cross-tenant skill-vector cache (master-side). Keyed by (contentHash, backendId, dimensions).
 * Pluggable so the handler is unit-testable without Postgres; the PG-backed impl is wired
 * at server construction. Baseline skills (shared by all tenants) are embedded once.
 */
export interface SkillEmbedCache {
  getMany(
    hashes: string[],
    backendId: string,
    dimensions: number,
  ): Promise<Map<string, Float32Array>>
  putMany(
    entries: Array<{ contentHash: string; vec: Float32Array }>,
    backendId: string,
    dimensions: number,
  ): Promise<void>
}
