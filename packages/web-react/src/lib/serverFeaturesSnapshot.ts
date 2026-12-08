/**
 * Lightweight, dependency-free bridge holding the latest hydrated `/api/features`
 * snapshot so non-React modules (`taskboardFeature.ts`, `download.ts`) can read
 * live server feature flags synchronously without importing React, DOM, or API code.
 *
 * Unhydrated / signed-out / stale-epoch states return `null`, allowing callers to
 * fall back cleanly to build-time `import.meta.env.VITE_*` defaults.
 */

export type ServerFeaturesSnapshot = Readonly<{
  chips: boolean;
  recipeSchedule: boolean;
  unfiledSuggest: boolean;
  timelineShadow: boolean;
  taskboard?: boolean;
  filecardSniff?: boolean;
}>;

type ActiveSnapshotRecord = {
  snapshot: ServerFeaturesSnapshot;
  owner: object | null;
  isValid: (() => boolean) | null;
};

let activeRecord: ActiveSnapshotRecord | null = null;

/** Synchronous read of the currently hydrated server features, or `null` if unhydrated / logged out. */
export function getServerFeaturesSnapshot(): ServerFeaturesSnapshot | null {
  if (!activeRecord) return null;
  if (activeRecord.isValid && !activeRecord.isValid()) {
    activeRecord = null;
    return null;
  }
  return activeRecord.snapshot;
}

/** Update the active hydrated snapshot (called by `useServerFeatures` store). */
export function setServerFeaturesSnapshot(
  snapshot: ServerFeaturesSnapshot | null,
  owner: object | null = null,
  isValid: (() => boolean) | null = null,
): void {
  if (!snapshot) {
    activeRecord = null;
    return;
  }
  activeRecord = { snapshot, owner, isValid };
}

/** Clear the active snapshot; when `owner` is provided, only clears if owned by that session. */
export function clearServerFeaturesSnapshot(owner?: object | null): void {
  if (!activeRecord) return;
  if (owner !== undefined && owner !== null && activeRecord.owner !== owner) return;
  activeRecord = null;
}
