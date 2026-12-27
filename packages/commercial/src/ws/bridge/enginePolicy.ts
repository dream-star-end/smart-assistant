import type { ModelAuthorityEngine } from "@openclaude/protocol";

/**
 * 哪些引擎的 turn 会以平台次级模型打 anthropic proxy `/v1/messages`,
 * 因此 authority/lease 必须签上 aux 放行集。
 */
export function engineUsesAnthropicAuxModels(engine: ModelAuthorityEngine): boolean {
  switch (engine) {
    case "ccb":
    case "cursor":
      return true;
    default:
      return false;
  }
}

export function isGrokEngineKind(kind: string | undefined): boolean {
  switch (kind) {
    case "grok":
      return true;
    default:
      return false;
  }
}

export function isNonCcbAuthorityEngine(kind: ModelAuthorityEngine): boolean {
  switch (kind) {
    case "ccb":
      return false;
    default:
      return true;
  }
}

export function matchesAuthorityEngine(
  actual: ModelAuthorityEngine,
  expected: ModelAuthorityEngine,
): boolean {
  return actual === expected;
}

// A coordinated dispatch may change placement after resolving the live catalog.
// Context-tier attestation excludes remote execution, whereas persistent execution
// requires a positive local placement. Keep those tests distinct on legacy input.
export function authorityLanePolicy(exec: {
  engine: ModelAuthorityEngine;
  placement: "local" | "remote_pool";
}) {
  const codex = matchesAuthorityEngine(exec.engine, "codex");
  const remoteNative = exec.placement === "remote_pool";
  return {
    checkCodexContextTier: codex && !remoteNative,
    permitsPersistentPlacement: codex && exec.placement === "local",
    antigravityLane: matchesAuthorityEngine(exec.engine, "antigravity"),
    remoteNative,
  };
}

const SERVER_BILLING_REQUEST_ID_ENGINES = new Set<ModelAuthorityEngine>([
  "codex",
  "antigravity",
  "pi",
]);

export function needsServerBillingRequestId(kind: ModelAuthorityEngine): boolean {
  return SERVER_BILLING_REQUEST_ID_ENGINES.has(kind);
}

const EXTERNAL_BILLING_ENGINES = new Map<unknown, "zcode" | "antigravity" | "cursor" | "pi">([
  ["zcode", "zcode"],
  ["antigravity", "antigravity"],
  ["cursor", "cursor"],
  ["pi", "pi"],
]);

export function classifyExternalBillingEngine(
  kind: unknown,
): "zcode" | "antigravity" | "cursor" | "pi" | null {
  return EXTERNAL_BILLING_ENGINES.get(kind) ?? null;
}
