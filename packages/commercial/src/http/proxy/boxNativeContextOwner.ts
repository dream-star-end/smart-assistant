/** Same token as protocol BOX_NATIVE_CONTEXT_OWNER. Kept local so this package does not require a new protocol export at test resolution time. */
export const BOX_NATIVE_CONTEXT_OWNER = "box-native-v1" as const;
export type BoxNativeContextOwner = typeof BOX_NATIVE_CONTEXT_OWNER;
/** Mirror of the ids in packages/protocol/src/boxApiModels.ts. This file takes
 * no import: the idle pipeline fixture loads it outside the workspace, where
 * the protocol package does not resolve. boxApiModels.test.ts in protocol
 * compares the two lists. */
export const BOX_NATIVE_CONTEXT_MODELS: readonly string[] = [
  "box-api-claude-opus-5-5",
  "box-api-claude-sonnet-5-5",
  "box-api-claude-haiku-4-5",
  "box-api-claude-haiku-5-5",
  "box-claude-opus-5-5",
  "box-claude-sonnet-5",
  "box-claude-haiku-5-5",
];
/** One listed model, kept for fixtures. Checks read the list. */
export const BOX_NATIVE_CONTEXT_MODEL = BOX_NATIVE_CONTEXT_MODELS[0]!;

/**
 * Source route-ready projection. True lets a verified gate issue the owner
 * and the limited budget. This is not a deploy, catalog write, or live flag.
 * Callers must pass this constant; request body and process env are not a source.
 */
export const BOX_NATIVE_CONTEXT_ROUTE_READY = true;

/** Real gate fields. `kind` / `profile` are not on ModelAuthorityDecision. */
export interface BoxNativeContextGate {
  authorityKind?: string | null;
  /**
   * Copied from a verified full authority envelope only.
   * Null on lease-only: that credential does not carry capabilityProfile.
   */
  verifiedSignedContextOwner?: string | null;
  descriptor?: {
    canonicalModel?: string;
    providerId?: string | null;
    capabilityProfile?: { ccb?: { contextOwner?: string } };
  } | null;
}

export interface BoxNativeContextRoute {
  kind: string;
}

export interface SignedCcbCapability {
  capabilityZero: boolean;
  supportsThinking: boolean;
  contextOwner?: BoxNativeContextOwner;
}

/**
 * Standalone mirror: the idle fixture loads this file outside the workspace.
 * The provider contract test compares the id against types/remotePoolProvider.
 */
export const REMOTE_POOL_PROVIDER_ID = "remote_pool" as const;

/** The only provider identities eligible for a native context location. */
const BOX_CONTEXT_LOCATIONS: ReadonlyMap<string, "remote" | "local"> = new Map([
  [REMOTE_POOL_PROVIDER_ID, "remote"],
  ["box_cli", "local"],
]);

/** A remote runner owns its own context but cannot use the local Box CLI
 * for compaction or receive a local-catalog context hint. Unknown providers
 * never inherit either capability from the model name. */
export function boxContextLocation(providerId: string | null | undefined): "remote" | "local" | null {
  return providerId == null ? null : BOX_CONTEXT_LOCATIONS.get(providerId) ?? null;
}

/**
 * Put the token on the signed descriptor only when the server route is ready,
 * the catalog itself declared the same token, and either the provider is the
 * Box route serving one of the listed Box models, or the row is a remote-pool
 * model (its native session lives on the pool node). A client body or env
 * value is not an input.
 */
export function issueBoxNativeContextOwner(input: {
  canonicalModel: string;
  providerId: string | null;
  declared: string | undefined;
  routeReady: boolean;
}): BoxNativeContextOwner | undefined {
  if (input.routeReady !== true) return undefined;
  if (input.declared !== BOX_NATIVE_CONTEXT_OWNER) return undefined;
  const location = boxContextLocation(input.providerId);
  if (location === "remote") return BOX_NATIVE_CONTEXT_OWNER;
  if (location !== "local") return undefined;
  if (!BOX_NATIVE_CONTEXT_MODELS.includes(input.canonicalModel)) return undefined;
  return BOX_NATIVE_CONTEXT_OWNER;
}

/**
 * Local-catalog (`GET /internal/v3/model-catalog`) persistence hint.
 * Local turns (`delegate` / `cron` / `synthetic`) never carry a signed remote
 * lane, and `modelCatalogClient` rejects `context_owner` on any row other than
 * `provider_id === "box_cli"` serving `BOX_NATIVE_CONTEXT_MODELS`.
 */
export function issueLocalCatalogBoxContextOwner(input: {
  canonicalModel: string;
  providerId: string | null;
  declared: string | undefined;
  routeReady: boolean;
}): BoxNativeContextOwner | undefined {
  if (boxContextLocation(input.providerId) !== "local") return undefined;
  return issueBoxNativeContextOwner(input);
}

/** Wire shape copied into the signed execution descriptor. */
export function signedCcbCapability(input: {
  canonicalModel: string;
  providerId: string | null;
  capabilityZero: boolean;
  supportsThinking: boolean;
  declaredContextOwner?: string;
  routeReady?: boolean;
}): SignedCcbCapability {
  const contextOwner = issueBoxNativeContextOwner({
    canonicalModel: input.canonicalModel,
    providerId: input.providerId,
    declared: input.declaredContextOwner,
    routeReady: input.routeReady ?? BOX_NATIVE_CONTEXT_ROUTE_READY,
  });
  return {
    capabilityZero: input.capabilityZero,
    supportsThinking: input.supportsThinking,
    ...(contextOwner === undefined ? {} : { contextOwner }),
  };
}

/**
 * Budget grant. Issuance rules stay in `issueBoxNativeContextOwner`.
 * Catalog declaration alone is not enough: the full authority envelope must
 * have carried the same token. Lease-only leaves `verifiedSignedContextOwner`
 * null and stays legacy. `routeReady` is the issuance constant, not
 * `OC_BOX_MODEL_API`.
 */
export function verifiedBoxNativeContextOwner(input: {
  authorityKind?: string | null;
  routeKind?: string | null;
  canonicalModel?: string | null;
  providerId?: string | null;
  declaredContextOwner?: string;
  verifiedSignedContextOwner?: string | null;
  routeReady: boolean;
}): BoxNativeContextOwner | null {
  if (input.authorityKind !== "bridge_signed") return null;
  if (input.routeKind !== "box") return null;
  if (input.verifiedSignedContextOwner !== BOX_NATIVE_CONTEXT_OWNER) return null;
  return issueBoxNativeContextOwner({
    canonicalModel: input.canonicalModel ?? "",
    providerId: input.providerId ?? null,
    declared: input.declaredContextOwner,
    routeReady: input.routeReady,
  }) ?? null;
}

/**
 * Byte-budget eligibility. This is not live-chain ownership.
 * Bridge still needs the signed contextOwner. A verified local_catalog gate
 * can select the same limited budget for an exact ready Box route, but
 * `getBoxNativeContextOwner` stays null and `verifiedSignedContextOwner`
 * must remain null. Local is not idle-only: any authorized container request
 * on this route gets the same ceiling.
 */
export function selectBoxNativeByteBudget(input: {
  authorityKind?: string | null;
  routeKind?: string | null;
  canonicalModel?: string | null;
  providerId?: string | null;
  declaredContextOwner?: string;
  verifiedSignedContextOwner?: string | null;
  routeReady: boolean;
  containerId?: bigint | null;
  externalApiKey?: boolean;
  transportConfigured?: boolean;
}): "legacy" | "box-native-v1" {
  if (verifiedBoxNativeContextOwner(input) !== null) return "box-native-v1";
  if (input.authorityKind !== "local_catalog") return "legacy";
  if (input.containerId == null || input.externalApiKey === true) return "legacy";
  if (input.transportConfigured !== true) return "legacy";
  if (input.routeKind !== "box") return "legacy";
  const declared = issueLocalCatalogBoxContextOwner({
    canonicalModel: input.canonicalModel ?? "",
    providerId: input.providerId ?? null,
    declared: input.declaredContextOwner,
    routeReady: input.routeReady,
  });
  return declared === BOX_NATIVE_CONTEXT_OWNER ? "box-native-v1" : "legacy";
}

/**
 * Read API aligned with ModelAuthorityDecision. Default `routeReady` is the
 * source constant. Does not read body or env.
 * local_catalog never returns the live-chain token.
 */
export function getBoxNativeContextOwner(
  gate: BoxNativeContextGate,
  route: BoxNativeContextRoute,
  routeReady: boolean = BOX_NATIVE_CONTEXT_ROUTE_READY,
): BoxNativeContextOwner | null {
  return verifiedBoxNativeContextOwner({
    authorityKind: gate.authorityKind,
    routeKind: route.kind,
    canonicalModel: gate.descriptor?.canonicalModel,
    providerId: gate.descriptor?.providerId,
    declaredContextOwner: gate.descriptor?.capabilityProfile?.ccb?.contextOwner,
    verifiedSignedContextOwner: gate.verifiedSignedContextOwner,
    routeReady,
  });
}
