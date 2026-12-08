// 系统设置与配置台账类型 —— 与后端 GET /api/admin/settings、GET /api/admin/config-registry、
// POST /api/admin/settings/:key/preview、POST /api/admin/settings/:key/rollback 对齐。
import type {
  AdminConfigCatalogItem,
  ConfigAffectedScope,
  ConfigPreviewResult,
  ConfigRiskTier,
  ConfigRollbackMode,
  ConfigRollbackRequest,
  ConfigSourceProvenance,
  ConfigTier,
} from "@openclaude/protocol/browser";

export type {
  AdminConfigCatalogItem,
  ConfigAffectedScope,
  ConfigPreviewResult,
  ConfigRiskTier,
  ConfigRollbackMode,
  ConfigRollbackRequest,
  ConfigSourceProvenance,
  ConfigTier,
};

/** 后端已知的 editor 类型；未知值回落等宽 JSON Textarea（保存前 JSON.parse 校验）。 */
export type SettingKind = "boolean" | "enum" | "number" | "string_array" | "model";

export type SettingMeta = {
  kind: SettingKind | string;
  enumValues?: string[];
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  description?: string;
};

export type SettingRow = {
  key: string;
  value: unknown;
  /** true = 未持久化，继承平台默认值；false = 已覆盖并写入 system_settings。 */
  is_default: boolean;
  description?: string | null;
  updated_at?: string | null;
  updated_by?: string | null;
  meta: SettingMeta;
};

export type SettingsResponse = { rows: SettingRow[] };

export type ConfigRegistryResponse = {
  items?: AdminConfigCatalogItem[];
  rows?: AdminConfigCatalogItem[];
  epoch?: string | number | null;
  total?: number;
};

export type ConfigPreviewEnvelope = ConfigPreviewResult | { preview: ConfigPreviewResult };
