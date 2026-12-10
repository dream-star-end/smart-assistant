import type { FlavorIdentity } from "./assertFlavor.js";

export type MultiTenantCommercialScheduler =
  | "tutorialModeration"
  | "marketplaceAiReview"
  | "pendingOrdersExpirer"
  | "sitePaySweeper";

export function isSelfhostFlavor(flavorIdentity: FlavorIdentity): boolean {
  return flavorIdentity.status === "ok" && flavorIdentity.flavor === "selfhost";
}

/**
 * Gate multi-tenant commercial background schedulers so single-tenant `selfhost`
 * deployments do not waste PG connections or emit timeout alerts on unused
 * commercial tables.
 *
 * `pendingOrdersExpirer` follows payment enablement (`paymentEnabled`) in
 * selfhost so enabling payments still enforces pending-order expiry without
 * needing to toggle all commercial schedulers.
 *
 * Commercial deployments (`flavor === "commercial"`) and legacy/dev runs without
 * a flavor manifest (`status === "skipped"`) retain default behavior untouched.
 */
/** ConfigRegistry key ids (OCV5-1166); the wrapper in `configRegistry/schedulerGate.ts` reads them. */
export const SCHEDULER_CONFIG_KEYS: Readonly<Record<MultiTenantCommercialScheduler, string>> = Object.freeze({
  tutorialModeration: "scheduler_tutorial_moderation_enabled",
  marketplaceAiReview: "scheduler_marketplace_ai_review_enabled",
  pendingOrdersExpirer: "scheduler_pending_orders_expirer_enabled",
  sitePaySweeper: "scheduler_site_pay_sweeper_enabled",
});

const SCHEDULER_ENV_KEYS: Readonly<Record<MultiTenantCommercialScheduler, string>> = Object.freeze({
  tutorialModeration: "OC_SCHEDULER_TUTORIAL_MODERATION_ENABLED",
  marketplaceAiReview: "OC_SCHEDULER_MARKETPLACE_AI_REVIEW_ENABLED",
  pendingOrdersExpirer: "OC_SCHEDULER_PENDING_ORDERS_EXPIRER_ENABLED",
  sitePaySweeper: "OC_SCHEDULER_SITE_PAY_SWEEPER_ENABLED",
});

function parseExplicitBool(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

export function shouldStartCommercialScheduler(
  scheduler: MultiTenantCommercialScheduler,
  args: {
    flavorIdentity: FlavorIdentity;
    runtimeChannel: string;
    paymentEnabled?: boolean;
    env?: NodeJS.ProcessEnv;
    /**
     * Explicit ConfigRegistry value for `SCHEDULER_CONFIG_KEYS[scheduler]` (DB override or env),
     * `undefined` while unset. When omitted, the matching `OC_SCHEDULER_*_ENABLED` env key is parsed.
     */
    explicit?: boolean;
  },
): boolean {
  const env = args.env ?? process.env;
  // OCV5-1166: an explicit per-scheduler config is authoritative; while unset the legacy
  // flavor-derived value applies (selfhost skips unless OC_SELFHOST_RUN_COMMERCIAL_SCHEDULERS=1).
  const selfhostSkips = isSelfhostFlavor(args.flavorIdentity) && env.OC_SELFHOST_RUN_COMMERCIAL_SCHEDULERS !== "1";
  const legacy = scheduler === "pendingOrdersExpirer" || scheduler === "sitePaySweeper"
    ? (selfhostSkips ? args.paymentEnabled === true : true)
    : !selfhostSkips;
  const enabled = args.explicit ?? parseExplicitBool(env[SCHEDULER_ENV_KEYS[scheduler]]) ?? legacy;
  if (!enabled) return false;
  switch (scheduler) {
    case "pendingOrdersExpirer":
      return env.COMMERCIAL_PENDING_ORDERS_EXPIRER_DISABLED !== "1";
    case "sitePaySweeper":
      return env.SITE_PAY_SWEEPER_DISABLED !== "1";
    case "tutorialModeration":
      return args.runtimeChannel === "v5";
    case "marketplaceAiReview":
      return args.runtimeChannel === "v5" && env.OC_MARKETPLACE_AI_REVIEW_DISABLED !== "1";
  }
}
