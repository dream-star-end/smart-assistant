/** Identity values and deployment policy shared by the host adapter and PG
 * runner. This module does not inspect the host, environment or artifact. */
export type Flavor = "commercial" | "selfhost";
export type DeployEnv = "prod" | "dogfood";
export type FlavorBuilder = "deploy-v5.sh" | "deploy-v5-selfhost.sh";
export type FlavorEffect =
  | "selfhost-pricing"
  | "selfhost-cursor-egress"
  | "selfhost-migrate-profile"
  | "selfhost-unit-install"
  | "dogfood-pricing"
  | "dogfood-cursor-egress"
  | "dogfood-migrate-profile"
  | "dogfood-unit-install"
  | "dogfood-host-channel"
  | "dogfood-system-actions";

export interface FlavorManifest {
  schema: number;
  flavor: Flavor;
  deployEnv?: DeployEnv;
  sourceCommit: string;
  builder: FlavorBuilder;
  expectedHosts: string[];
  expectedRoots: string[];
  expectedDbNames: string[];
  guardGeneration: number;
}

export class FlavorIdentityError extends Error {
  constructor(message: string) {
    super(`[flavor-identity] ${message}`);
    this.name = "FlavorIdentityError";
  }
}

export type FlavorIdentity =
  | { status: "skipped"; reason: "no-manifest" }
  | {
      status: "ok";
      flavor: Flavor;
      deployEnv?: DeployEnv;
      manifest: FlavorManifest;
      manifestPath: string;
    };

export function resolveDeployEnv(identity: FlavorIdentity): DeployEnv | null {
  if (identity.status !== "ok") return null;
  return identity.deployEnv ?? flavorToDeployEnv(identity.flavor);
}

/** Structural identity accepted by the env-lock helpers (real FlavorIdentity or a loose boot stub). */
export interface DeployEnvIdentityLike {
  readonly status: string;
  readonly flavor?: string;
  readonly deployEnv?: string;
}

function deployEnvOfIdentity(identity: DeployEnvIdentityLike | null | undefined): DeployEnv | null {
  if (!identity || identity.status !== "ok") return null;
  if (identity.deployEnv !== undefined) return isDeployEnv(identity.deployEnv) ? identity.deployEnv : null;
  return isFlavor(identity.flavor) ? flavorToDeployEnv(identity.flavor) : null;
}

/** True only for a proven (status=ok) `deployEnv=dogfood` identity; legacy `flavor=selfhost` maps here. */
export function isDogfoodEnv(identity: DeployEnvIdentityLike | null | undefined): boolean {
  return deployEnvOfIdentity(identity) === "dogfood";
}

/** True only for a proven (status=ok) `deployEnv=prod` identity; legacy `flavor=commercial` maps here. */
export function isProdEnv(identity: DeployEnvIdentityLike | null | undefined): boolean {
  return deployEnvOfIdentity(identity) === "prod";
}

export function isFlavor(value: unknown): value is Flavor {
  return value === "commercial" || value === "selfhost";
}

export function isDeployEnv(value: unknown): value is DeployEnv {
  return value === "prod" || value === "dogfood";
}

export function flavorToDeployEnv(flavor: Flavor): DeployEnv {
  return flavor === "selfhost" ? "dogfood" : "prod";
}

export function deployEnvToFlavor(deployEnv: DeployEnv): Flavor {
  return deployEnv === "dogfood" ? "selfhost" : "commercial";
}
