/** Shared, query-free descriptor of the result of a fenced model authorization load.
 * The loader alone performs grant/epoch checks and subscription lookups. */
export type UserModelAuthz = {
  uid?: string | number | bigint | null;
  role: "user" | "admin";
  grantedModelIds: ReadonlySet<string>;
  /** Account-scoped hard denials override visibility and explicit grants. */
  deniedModelIds?: ReadonlySet<string>;
  /** Personal subscription_plans.tier, or null if none/expired. */
  userPlanTier?: number | null;
  /** Highest-tier active org plan code, if the user is an org member. */
  orgPlanCode?: string | null;
};

export type UserModelAuthzLoader = (
  uid: bigint,
  requiredEpoch?: bigint,
) => Promise<UserModelAuthz>;

export class UserModelAuthzEpochMismatchError extends Error {
  constructor(
    readonly requiredEpoch: bigint,
    readonly loadedEpoch: bigint,
  ) {
    super(`user model authz epoch mismatch: required=${requiredEpoch} loaded=${loadedEpoch}`);
    this.name = "UserModelAuthzEpochMismatchError";
  }
}

export interface UserModelScope {
  uid: number | string | bigint;
  role: "user" | "admin";
  grantedModelIds: ReadonlySet<string>;
  deniedModelIds?: ReadonlySet<string>;
  userPlanTier?: number | null;
  orgPlanCode?: string | null;
}

/** Catalog/list/canUse scope from the fenced authz loader. */
export function scopeFromAuthz(
  uid: number | string | bigint,
  authz: UserModelAuthz,
): UserModelScope {
  return {
    uid,
    role: authz.role,
    grantedModelIds: authz.grantedModelIds,
    deniedModelIds: authz.deniedModelIds,
    userPlanTier: authz.userPlanTier ?? null,
    orgPlanCode: authz.orgPlanCode ?? null,
  };
}
