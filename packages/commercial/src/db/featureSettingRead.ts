/** One read path for runtime feature consumers and the admin single-setting endpoint.
 * The admin service retains key admission, mutations, redaction and audit. */
import { DEEPSEEK_AUTO_DREAM_MODEL } from "@openclaude/protocol";
import { z } from "zod";
import { configRegistry } from "../configRegistry/index.js";
import { query } from "./queries.js";

/** Legacy values used only if the registered spec is unavailable. */
export const featureSettingDefaults = {
  onboarding_enabled: { schema: z.boolean(), defaultValue: false },
  onboarding_dry_run: { schema: z.boolean(), defaultValue: false },
  auto_dream_model: { schema: z.string().min(1).max(64), defaultValue: DEEPSEEK_AUTO_DREAM_MODEL },
};

export function settingTimestamp(val: unknown): string {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? new Date(0).toISOString() : val.toISOString();
  }
  if (typeof val === "string" && val.length > 0) return val;
  return new Date().toISOString();
}

/** Keep an absent row (registry fallback) distinct from invalid data (spec default). */
export async function readResolvedSetting(
  key: string,
  { schema, defaultValue }: { schema: z.ZodTypeAny; defaultValue: unknown },
) {
  const r = await query<{
    value: unknown;
    description: string | null;
    updated_at: Date;
    updated_by: string | null;
  }>(
    `SELECT value, description, updated_at, updated_by::text AS updated_by
       FROM system_settings WHERE key = $1`,
    [key],
  );
  if (r.rows.length === 0) {
    const fallbackValue = configRegistry.hasSettingKey(key)
      ? configRegistry.getBySettingKey(key)
      : defaultValue;
    return {
      key,
      value: fallbackValue,
      description: null,
      updated_at: new Date(0).toISOString(),
      updated_by: null,
      is_default: true,
    };
  }
  const row = r.rows[0];
  const parsed = schema.safeParse(row.value);
  return {
    key,
    value: parsed.success ? parsed.data : defaultValue,
    description: row.description,
    updated_at: settingTimestamp(row.updated_at),
    updated_by: row.updated_by,
    is_default: false,
  };
}

type FeatureKey = keyof typeof featureSettingDefaults;

export function readFeatureSetting(key: "auto_dream_model"): Promise<{ value: string }>;
export function readFeatureSetting(key: Exclude<FeatureKey, "auto_dream_model">): Promise<{ value: boolean }>;
export function readFeatureSetting(key: FeatureKey): Promise<{ value: unknown }> {
  const spec = configRegistry.getSpecBySettingKey(key) ?? featureSettingDefaults[key];
  return readResolvedSetting(key, spec);
}
