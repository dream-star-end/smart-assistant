import { REMOTE_BRAIN_ENGINE_GROK_BUILD } from "../platformDefaults.js";
import { configRegistry, resolveConfigWithLegacy } from "./index.js";
import type { FlavorIdentity } from "../flavor/assertFlavor.js";
import type { UserModelAuthz } from "../types/userModelScope.js";
import type { PerUidPolicy } from "./specs/helpers.js";

/**
 * Local Anthropic Claude Code models retired on selfhost (OCV5-754).
 * Remote / Go / Box Claude (`box-claude-*`, `*-remote`, `*-go`, `antigravity-claude-*`,
 * `cc5-remote-*`) stay enabled.
 */
export function isLocalAnthropicClaudeModelId(modelId: string): boolean {
  return modelId.startsWith("claude-") && !modelId.endsWith("-remote") && !modelId.endsWith("-go");
}

export function isSelfhostDeployment(): boolean {
  return deploymentIdentity?.status === "ok" && deploymentIdentity.flavor === "selfhost";
}

export function isCommercialDeployment(): boolean {
  return deploymentIdentity?.status === "ok" && deploymentIdentity.flavor === "commercial";
}

/** Rollout eligibility only. Without a uid this checks if the master can start the pool. */
export function isCommercialRemotePoolEnabled(uid?: number | string | bigint): boolean {
  if (!isCommercialDeployment() || !configRegistry.get<boolean>("remote_pool_execution_enabled")) return false;
  const policy = configRegistry.get<PerUidPolicy>("remote_pool_v4_enabled");
  if (!policy.enabled) return false;
  if (uid === undefined) return true;
  const key = String(uid);
  return /^[1-9][0-9]{0,18}$/.test(key) && (!policy.allowedUids.length || policy.allowedUids.includes(key));
}

/** Additional ceiling, never a substitute for catalog, plan, visibility or deny checks.
 * A local grant, an alias grant or a rollout UID is not a grant on the remote canonical. */
export function allowsRemoteModel(
  canonical: string,
  placement: string | undefined,
  scope?: UserModelAuthz,
): boolean {
  if (placement !== "remote_pool" && !canonical.endsWith("-remote")) return true;
  if (isSelfhostDeployment()) return true;
  return scope?.uid != null && (scope.role === "admin" || scope.grantedModelIds.has(canonical)) &&
    isCommercialRemotePoolEnabled(scope.uid);
}

/**
 * OCV5-1166 U5: local CC disablement is config-first (`local_cc_disabled`);
 * legacy fallback = verified selfhost identity (OCV5-754).
 */
export function isLocalCcDisabled(env?: NodeJS.ProcessEnv): boolean {
  return resolveConfigWithLegacy<boolean>(
    "local_cc_disabled",
    () => (isSelfhostDeployment() ? true : undefined),
    env ? { env } : undefined,
  );
}

/** @deprecated name kept for existing callers; delegates to the config-first {@link isLocalCcDisabled}. */
export function isSelfhostLocalCcDisabled(): boolean {
  return isLocalCcDisabled();
}

/** Config-first Grok availability (`grok_enabled`); legacy fallback = selfhost deploy policy file. */
export function isGrokEnabled(env?: NodeJS.ProcessEnv): boolean {
  return resolveConfigWithLegacy<boolean>(
    "grok_enabled",
    () => (isSelfhostDeployment() ? deploymentGrokEnabled : undefined),
    env ? { env } : undefined,
  );
}

function isGrokModelId(modelId: string): boolean {
  return modelId === REMOTE_BRAIN_ENGINE_GROK_BUILD || modelId.startsWith(`${REMOTE_BRAIN_ENGINE_GROK_BUILD}-`);
}

/** Pure policy over resolved switches. */
export function modelAvailableByPolicy(localCcDisabled: boolean, grokEnabled: boolean, modelId: string): boolean {
  if (localCcDisabled && isLocalAnthropicClaudeModelId(modelId)) return false;
  return grokEnabled || !isGrokModelId(modelId);
}

/** OCV5-713 / OCV5-754: one versioned policy governs user availability and catalog visibility. */
export function modelAvailableForIdentity(
  identity: FlavorIdentity | undefined,
  grokEnabled: boolean,
  modelId: string,
): boolean {
  if (identity?.status !== "ok" || identity.flavor !== "selfhost") return true;
  return modelAvailableByPolicy(true, grokEnabled, modelId);
}

let deploymentIdentity: FlavorIdentity | undefined;
let deploymentGrokEnabled = true;

/** Boot only: master and egress read the policy in their verified release. */
export function initializeModelAvailability(
  identity: FlavorIdentity,
  readSelfhostPolicy: (manifestPath: string) => boolean,
): void {
  if (identity.status !== "ok") return;
  if (deploymentIdentity?.status === "ok" && deploymentIdentity.flavor !== identity.flavor) {
    throw new Error("Model availability deployment identity cannot change");
  }
  let grokEnabled = true;
  // An explicit grok_enabled (DB/env) makes the legacy selfhost policy file optional.
  const grokExplicit = configRegistry.resolve<boolean>("grok_enabled").provenance !== "default";
  if (identity.flavor === "selfhost" && !grokExplicit) {
    grokEnabled = readSelfhostPolicy(identity.manifestPath);
  }
  deploymentIdentity = identity;
  deploymentGrokEnabled = grokEnabled;
}

export function isModelAvailable(modelId: string): boolean {
  return modelAvailableByPolicy(isLocalCcDisabled(), isGrokEnabled(), modelId);
}
