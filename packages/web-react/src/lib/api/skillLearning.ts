import type { AuthSession } from "../types";
import { fetchAuthenticated, jsonOrThrow } from "./http";

export interface SkillLearningItem {
  id: string;
  name: string;
  kind: "suggestion" | "review" | "hint";
  status: "observed" | "candidate" | "active" | "paused";
  reason: string;
  locked?: boolean;
  views: number;
  issues: number;
  verified: number;
  unknown: number;
}

export interface SkillLearningSettings {
  enabled: boolean;
  unified?: boolean;
  autoMaintain?: boolean;
  revision: number;
  items: SkillLearningItem[];
}

export type SkillLearningChange =
  | { action: "enable" | "disable" | "clear" | "enable-auto" | "disable-auto" }
  | { action: "pause" | "resume" | "revert"; id: string };

function isLearningItem(row: SkillLearningItem) {
  return typeof row?.id === "string" && row.id.length > 0 &&
    (row.locked === undefined || typeof row.locked === "boolean") &&
    typeof row.name === "string" && typeof row.reason === "string" &&
    ["suggestion", "review", "hint"].includes(row.kind) &&
    ["observed", "candidate", "active", "paused"].includes(row.status) &&
    [row.views, row.issues, row.verified, row.unknown].every((count) => Number.isSafeInteger(count) && count >= 0);
}

/** Loaded only from the personal settings dialog. Never infer a successful write. */
export async function requestSkillLearning(
  auth: AuthSession,
  signal: AbortSignal,
  change?: SkillLearningChange & { revision: number },
): Promise<SkillLearningSettings> {
  const settings = await jsonOrThrow<SkillLearningSettings>(
    fetchAuthenticated(auth, "/api/skills/lifecycle/settings", {
      signal,
      cache: "no-store",
      ...(change ? { method: "POST", body: JSON.stringify(change) } : {}),
    }),
  );
  if (typeof settings?.enabled !== "boolean" || !Number.isSafeInteger(settings.revision) ||
      (settings.unified !== undefined && typeof settings.unified !== "boolean") ||
      (settings.unified && settings.autoMaintain !== settings.enabled) ||
      (settings.autoMaintain !== undefined && typeof settings.autoMaintain !== "boolean") ||
      (!settings.enabled && settings.autoMaintain) ||
      (change?.action === "enable-auto" && settings.autoMaintain !== true) ||
      (change?.action === "disable-auto" && settings.autoMaintain !== false) ||
      !Array.isArray(settings.items) || !settings.items.every(isLearningItem)) {
    throw new Error("Invalid skill learning settings");
  }
  return settings;
}
