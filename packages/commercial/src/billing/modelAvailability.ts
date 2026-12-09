import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configRegistry, resolveConfigWithLegacy } from "../configRegistry/index.js";
import type { FlavorIdentity } from "../flavor/assertFlavor.js";

/**
 * Local Anthropic Claude Code models retired on selfhost (OCV5-754).
 * Remote / Go / Box Claude (`box-claude-*`, `*-remote`, `*-go`, `antigravity-claude-*`,
 * `cc5-remote-*`) stay enabled.
 */
export function isLocalAnthropicClaudeModelId(modelId: string): boolean {
  return modelId.startsWith("claude-") && !modelId.endsWith("-remote") && !modelId.endsWith("-go");
}

function isSelfhostDeployment(): boolean {
  return deploymentIdentity?.status === "ok" && deploymentIdentity.flavor === "selfhost";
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
  return modelId === "grok-build" || modelId.startsWith("grok-build-");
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
export function configureModelAvailability(identity: FlavorIdentity): void {
  if (identity.status !== "ok") return;
  if (deploymentIdentity?.status === "ok" && deploymentIdentity.flavor !== identity.flavor) {
    throw new Error("Model availability deployment identity cannot change");
  }
  let grokEnabled = true;
  // An explicit grok_enabled (DB/env) makes the legacy selfhost policy file optional.
  const grokExplicit = configRegistry.resolve<boolean>("grok_enabled").provenance !== "default";
  if (identity.flavor === "selfhost" && !grokExplicit) {
    const file = join(dirname(identity.manifestPath), "deploy/v5-selfhost/model-availability.json");
    const policy: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!policy || typeof policy !== "object" || !("grokEnabled" in policy) ||
        typeof policy.grokEnabled !== "boolean") {
      throw new Error("Selfhost model policy requires boolean grokEnabled");
    }
    grokEnabled = policy.grokEnabled;
  }
  deploymentIdentity = identity;
  deploymentGrokEnabled = grokEnabled;
}

export function isModelAvailable(modelId: string): boolean {
  return modelAvailableByPolicy(isLocalCcDisabled(), isGrokEnabled(), modelId);
}
