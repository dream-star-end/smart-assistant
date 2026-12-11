/** OCV5-1167: pure ticket-approval state machine moved to @openclaude/client-core; Web layers runtime /api/features gating over build-time fallback. */
import { getServerFeaturesSnapshot } from "@openclaude/client-core/serverFeaturesSnapshot";
import {
  setDefaultTaskboardEnabled,
  taskboardEnabledFromBuildEnv,
} from "@openclaude/client-core/taskboardFeature";

/** Selfhost/default stays enabled; official commercial deploy sets the build fallback flag to 0. */
export const TASKBOARD_ENABLED = taskboardEnabledFromBuildEnv(
  import.meta.env?.VITE_TASKBOARD_ENABLED,
);
setDefaultTaskboardEnabled(TASKBOARD_ENABLED);

export type RuntimeCapabilityFlags = {
  readonly taskboard?: boolean;
  readonly sites?: boolean;
  readonly connectors?: boolean;
  readonly plugins?: boolean;
  readonly org?: boolean;
};

function readRuntimeSnapshotFlags(): RuntimeCapabilityFlags | null {
  return getServerFeaturesSnapshot() as RuntimeCapabilityFlags | null;
}

/** Sites capability: prefers runtime `/api/features.sites`, defaults to true when unspecified. */
export function isSitesFeatureEnabled(features?: RuntimeCapabilityFlags | null): boolean {
  if (typeof features?.sites === "boolean") return features.sites;
  const snap = readRuntimeSnapshotFlags();
  if (typeof snap?.sites === "boolean") return snap.sites;
  return true;
}

/** Connectors / plugins capability: prefers runtime `/api/features.{plugins,connectors}`, defaults to true when unspecified. */
export function isConnectorsFeatureEnabled(features?: RuntimeCapabilityFlags | null): boolean {
  if (typeof features?.plugins === "boolean") return features.plugins;
  if (typeof features?.connectors === "boolean") return features.connectors;
  const snap = readRuntimeSnapshotFlags();
  if (typeof snap?.plugins === "boolean") return snap.plugins;
  if (typeof snap?.connectors === "boolean") return snap.connectors;
  return true;
}

/** Organization workspace capability: prefers runtime `/api/features.org`, defaults to true when unspecified. */
export function isOrgFeatureEnabled(features?: RuntimeCapabilityFlags | null): boolean {
  if (typeof features?.org === "boolean") return features.org;
  const snap = readRuntimeSnapshotFlags();
  if (typeof snap?.org === "boolean") return snap.org;
  return true;
}

export * from "@openclaude/client-core/taskboardFeature";
