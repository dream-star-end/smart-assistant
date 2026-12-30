/**
 * OCV5-1155 — Read-only Admin Config Registry Catalog endpoint.
 *
 * `GET /api/admin/config-registry` (`requireAdmin` + router-level `requireAdminVerifyDb`).
 * ?view=budgets returns a numeric allowlist plus the requesting admin’s own recent observation.
 * Supports `?tier=L0|L1|L2&domain=...&q=...`.
 * All 66 L0 secret keys are always redacted (`effectiveValue: null`, `redacted: true`,
 * `configured: boolean`).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigTier } from "@openclaude/protocol";
import { admitRequest } from "../../middleware/requestAdmission.js";
import { configRegistry } from "../../configRegistry/index.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { readExperienceBudgetObservation } from "../../middleware/experienceBudgetObservation.js";
import { buildExperienceBudgetSnapshot } from "./experienceBudgets.js";
import { HttpError, sendJson } from "../util.js";

const VALID_TIERS = new Set<string>(["L0", "L1", "L2"]);

export async function handleAdminListConfigRegistry(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest("admin-read", req, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);

  if (url.searchParams.get("view") === "budgets") {
    const sample = /^[1-9]\d{0,18}$/.test(admin.id) ? readExperienceBudgetObservation(BigInt(admin.id)) : null;
    sendJson(res, 200, buildExperienceBudgetSnapshot(configRegistry, sample), { "Cache-Control": "private, no-store" });
    return;
  }

  const rawTier = url.searchParams.get("tier")?.trim();
  let tier: ConfigTier | undefined;
  if (rawTier) {
    if (!VALID_TIERS.has(rawTier)) {
      throw new HttpError(400, "VALIDATION", `invalid tier filter: ${rawTier}`, {
        issues: [{ path: "tier", message: "must be L0, L1, or L2" }],
      });
    }
    tier = rawTier as ConfigTier;
  }

  const domain = url.searchParams.get("domain")?.trim() || undefined;
  const q = url.searchParams.get("q")?.trim() || undefined;

  const items = configRegistry.listCatalog({ tier, domain, q });
  sendJson(res, 200, {
    epoch: configRegistry.getEpoch().toString(),
    total: items.length,
    items,
  });
}
