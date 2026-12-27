/** Per-source, epoch-fenced recovery. Never reads a catalog or refreshes a user
 * projection itself: only compare the caller's already-fenced snapshots. */
import { createLimitRegistry } from "@openclaude/kernel";
import { UnknownCapabilitySchemaError } from "./modelCapability.js";
import type { ModelCatalogSnapshot, ModelExecutionDescriptor, UserModelScope } from "../billing/modelCatalog.js";

/**
 * 快照来源的窄接口(生产 = `ModelCatalogCache`,结构满足)。
 * gate 只需要"一份已 fence 过的快照";单测据此不必拉 PG。
 */
export interface CatalogSource {
  assertFresh(): Promise<ModelCatalogSnapshot>;
  /** Optional synchronous rebuild for same-epoch remote-recovery convergence (OCV5-961). */
  rebuild?(): Promise<ModelCatalogSnapshot>;
}

const limits = createLimitRegistry();
limits.register({
  id: "commercial.model_gate.same_epoch_snapshots", domain: "commercial.model_gate",
  tier: "L2_budget", unit: "snapshots", owner: "commercial", value: 8, tunable: false,
  rationale: "Limit retained predecessors after verified same-epoch recovery. Older revisions require a retry.",
  onHit: "backpressure",
});
const MAX_SAME_EPOCH_RECOVERY_SNAPSHOTS = limits.resolve("commercial.model_gate.same_epoch_snapshots");

function descriptorsEqual(
  a: ModelExecutionDescriptor | null,
  b: ModelExecutionDescriptor | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.canonicalModel === b.canonicalModel &&
    a.engine === b.engine &&
    a.providerId === b.providerId &&
    a.upstreamModelId === b.upstreamModelId &&
    a.contextWindow === b.contextWindow &&
    a.capabilitySchemaVersion === b.capabilitySchemaVersion &&
    a.defaultEffort === b.defaultEffort &&
    a.placement === b.placement &&
    JSON.stringify(a.capabilityProfile) === JSON.stringify(b.capabilityProfile)
  );
}

/**
 * OCV5-961: Verifies whether transitioning `prev -> next` within the SAME `securityEpoch`
 * is strictly a pure `remote_pool` availability recovery (zero model removals, zero field
 * mutations on existing active models, zero pricing/visibility/alias changes, only new
 * `placement === 'remote_pool'` entries becoming active).
 */
export function isPureRemotePoolRecoveryTransition(
  prev: ModelCatalogSnapshot,
  next: ModelCatalogSnapshot,
): boolean {
  if (prev.securityEpoch !== next.securityEpoch) return false;
  if (prev.executionRevision === next.executionRevision) return false;
  if (prev.billingRevision !== next.billingRevision) return false;

  const prevActive = new Set(prev.activeModelIds());
  const nextActive = new Set(next.activeModelIds());

  for (const modelId of prevActive) {
    if (!nextActive.has(modelId)) return false;
    let prevDesc: ModelExecutionDescriptor | null;
    let nextDesc: ModelExecutionDescriptor | null;
    try {
      prevDesc = prev.resolve(modelId);
      nextDesc = next.resolve(modelId);
    } catch {
      return false;
    }
    if (!descriptorsEqual(prevDesc, nextDesc)) return false;
    const prevPricing = prev.pricing.get(modelId);
    const nextPricing = next.pricing.get(modelId);
    if (
      prevPricing?.visibility !== nextPricing?.visibility ||
      prevPricing?.minPlanCode !== nextPricing?.minPlanCode ||
      prevPricing?.minPlanTier !== nextPricing?.minPlanTier
    ) {
      return false;
    }
  }

  let addedRemoteCount = 0;
  for (const modelId of nextActive) {
    if (prevActive.has(modelId)) continue;
    const nextEntry = next.entries.find((e) => e.modelId === modelId && e.state === "active");
    if (!nextEntry || nextEntry.placement !== "remote_pool") {
      return false;
    }
    addedRemoteCount += 1;
  }
  if (addedRemoteCount === 0) return false;

  for (const [alias] of prev.aliases) {
    const prevTarget = prev.aliasToCanonical(alias);
    if (prevActive.has(prevTarget) && next.aliasToCanonical(alias) !== prevTarget) {
      return false;
    }
  }
  return true;
}

/**
 * Tracks bounded same-epoch pure remote-pool recovery predecessor snapshots so in-flight
 * turns on unaffected models (e.g. `deepseek-v4-flash`) are not evicted with 409 when
 * unrelated `*-remote` models auto-recover. Immediately clears on any epoch advance or
 * non-recovery catalog change (fail-closed).
 */
export class SameEpochRecoveryHistory {
  private epoch: bigint | null = null;
  private latest: ModelCatalogSnapshot | null = null;
  private predecessors: ModelCatalogSnapshot[] = [];

  observe(next: ModelCatalogSnapshot | null): void {
    if (!next) return;
    if (this.epoch === null || this.epoch !== next.securityEpoch) {
      this.epoch = next.securityEpoch;
      this.latest = next;
      this.predecessors = [];
      return;
    }
    const prev = this.latest;
    if (prev === null || prev.executionRevision === next.executionRevision) {
      this.latest = next;
      return;
    }
    if (isPureRemotePoolRecoveryTransition(prev, next)) {
      if (!this.predecessors.some((p) => p.executionRevision === prev.executionRevision)) {
        this.predecessors.push(prev);
        if (this.predecessors.length > MAX_SAME_EPOCH_RECOVERY_SNAPSHOTS) {
          this.predecessors.shift();
        }
      }
      this.latest = next;
      return;
    }
    this.latest = next;
    this.predecessors = [];
  }

  snapshotsForEpoch(epoch: bigint): readonly ModelCatalogSnapshot[] {
    return this.epoch === epoch ? this.predecessors : [];
  }
}

const recoveryHistoryByCatalog = new WeakMap<CatalogSource, SameEpochRecoveryHistory>();

export function getOrCreateRecoveryHistory(catalog: CatalogSource): SameEpochRecoveryHistory {
  let history = recoveryHistoryByCatalog.get(catalog);
  if (!history) {
    history = new SameEpochRecoveryHistory();
    recoveryHistoryByCatalog.set(catalog, history);
  }
  return history;
}

function safeResolveSnapshotDescriptor(
  snapshot: ModelCatalogSnapshot,
  modelId: string,
): ModelExecutionDescriptor | null {
  try {
    return snapshot.resolve(modelId);
  } catch (err) {
    if (err instanceof UnknownCapabilitySchemaError) return null;
    throw err;
  }
}

export function matchesSameEpochRecoveryExecution(
  predecessors: readonly ModelCatalogSnapshot[],
  current: ModelCatalogSnapshot,
  executionRevision: string,
  canonicalModel: string,
  authorityCanonicalModel: string,
): boolean {
  const currentDesc = safeResolveSnapshotDescriptor(current, canonicalModel);
  const currentAuthDesc =
    authorityCanonicalModel === canonicalModel
      ? currentDesc
      : safeResolveSnapshotDescriptor(current, authorityCanonicalModel);
  for (const prior of predecessors) {
    if (prior.securityEpoch !== current.securityEpoch) continue;
    if (prior.executionRevision !== executionRevision) continue;
    if (!descriptorsEqual(safeResolveSnapshotDescriptor(prior, canonicalModel), currentDesc)) {
      continue;
    }
    if (
      authorityCanonicalModel !== canonicalModel &&
      !descriptorsEqual(safeResolveSnapshotDescriptor(prior, authorityCanonicalModel), currentAuthDesc)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function matchesSameEpochRecoveryProjection(
  predecessors: readonly ModelCatalogSnapshot[],
  current: ModelCatalogSnapshot,
  scope: UserModelScope,
  claimedProjectionRevision: string,
  canonicalModel: string,
): boolean {
  const currentDesc = safeResolveSnapshotDescriptor(current, canonicalModel);
  for (const prior of predecessors) {
    if (prior.securityEpoch !== current.securityEpoch) continue;
    if (prior.projectionRevisionFor(scope) !== claimedProjectionRevision) continue;
    if (!descriptorsEqual(safeResolveSnapshotDescriptor(prior, canonicalModel), currentDesc)) {
      continue;
    }
    if (!prior.canUseModel(scope, canonicalModel)) continue;
    return true;
  }
  return false;
}
