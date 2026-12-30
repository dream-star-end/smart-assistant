import type {
  AdminConfigCatalogItem,
  ConfigAffectedScope,
  ConfigPreviewEnvelope,
  ConfigPreviewResult,
  ConfigRegistryResponse,
  ConfigRiskTier,
  ConfigSourceProvenance,
  ConfigTier,
} from "./types";

export const TIER_META: Record<
  ConfigTier,
  { label: string; shortLabel: string; tone: "neutral" | "info" | "accent" }
> = {
  L0: { label: "L0 冷启动", shortLabel: "L0", tone: "neutral" },
  L1: { label: "L1 控制面热更", shortLabel: "L1", tone: "info" },
  L2: { label: "L2 跨进程热更", shortLabel: "L2", tone: "accent" },
};

export const PROVENANCE_META: Record<
  ConfigSourceProvenance,
  { label: string; tone: "info" | "warning" | "neutral" | "danger" }
> = {
  db_override: { label: "DB 覆盖", tone: "info" },
  env_fallback: { label: "Env 回退", tone: "warning" },
  default: { label: "默认值", tone: "neutral" },
  l0_env_only: { label: "L0 冷启", tone: "neutral" },
  l0_gate_blocked: { label: "L0 门控拦截", tone: "danger" },
};

export const RISK_TIER_META: Record<
  ConfigRiskTier,
  { label: string; tone: "danger" | "warning" | "neutral" }
> = {
  T2: { label: "T2 高危", tone: "danger" },
  T1: { label: "T1 中危", tone: "warning" },
  T0: { label: "T0 常规", tone: "neutral" },
};

export const SCOPE_META: Record<
  ConfigAffectedScope,
  { label: string; tone: "info" | "warning" | "accent" | "success" }
> = {
  master: { label: "master", tone: "info" },
  egress: { label: "egress", tone: "warning" },
  container: { label: "container", tone: "accent" },
  browser: { label: "browser", tone: "success" },
};

export function formatConfigValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") return value === "" ? '""' : value;
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function isSecretCatalogItem(item: AdminConfigCatalogItem): boolean {
  return item.redacted || item.sensitivity === "secret";
}

export function isEpochConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "CONFIG_EPOCH_CONFLICT";
}

export function normalizeCatalogResponse(
  data: ConfigRegistryResponse | AdminConfigCatalogItem[] | null | undefined,
): { items: AdminConfigCatalogItem[]; epoch: string | null } {
  if (Array.isArray(data)) {
    const epoch = data[0]?.epoch ? String(data[0].epoch) : null;
    return { items: data, epoch };
  }
  const items = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.rows)
      ? data.rows
      : [];
  const rawEpoch = data?.epoch ?? items[0]?.epoch ?? null;
  return {
    items,
    epoch: rawEpoch !== null && rawEpoch !== undefined ? String(rawEpoch) : null,
  };
}

export function normalizePreviewResponse(
  data: ConfigPreviewEnvelope,
): ConfigPreviewResult {
  if (data && typeof data === "object" && "preview" in data && data.preview) {
    return data.preview;
  }
  return data as ConfigPreviewResult;
}
