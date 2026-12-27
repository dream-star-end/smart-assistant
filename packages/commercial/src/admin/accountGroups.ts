/** Inputs and redacted audit projections. No pool writes or account lifecycle here. */
import type {
  AccountGroupKind, AccountGroupProvider, AccountGroupRow, RelayCredentialRow, RelayCredentialStatus,
} from "../account-pool/groups.js";

export function groupSnapshot(row: AccountGroupRow): Record<string, unknown> {
  return {
    id: row.id.toString(),
    label: row.label,
    kind: row.kind,
    provider: row.provider,
    enabled: row.enabled,
    priority: row.priority,
    models: row.models,
  };
}

export function credentialSnapshot(row: RelayCredentialRow): Record<string, unknown> {
  return {
    id: row.id.toString(),
    group_id: row.group_id.toString(),
    label: row.label,
    base_url: row.base_url,
    model_provider: row.model_provider,
    provider_name: row.provider_name,
    wire_api: row.wire_api,
    preferred_auth_method: row.preferred_auth_method,
    disable_response_storage: row.disable_response_storage,
    status: row.status,
    health_score: row.health_score,
    cooldown_until: row.cooldown_until?.toISOString() ?? null,
  };
}

export interface AdminCreateAccountGroupInput {
  label: string;
  kind: AccountGroupKind;
  provider: AccountGroupProvider;
  enabled?: boolean;
  priority?: number;
  models?: string[];
}

export interface AdminPatchAccountGroupInput {
  label?: string;
  enabled?: boolean;
  priority?: number;
}

export interface AdminCreateRelayCredentialInput {
  group_id: bigint | string;
  label: string;
  base_url: string;
  model_provider: string;
  provider_name?: string | null;
  wire_api?: "responses" | "chat";
  preferred_auth_method?: "apikey" | "chatgpt";
  disable_response_storage?: boolean;
  api_key: string;
  status?: RelayCredentialStatus;
  health_score?: number;
}

export interface AdminPatchRelayCredentialInput {
  label?: string;
  base_url?: string;
  model_provider?: string;
  provider_name?: string | null;
  wire_api?: "responses" | "chat";
  preferred_auth_method?: "apikey" | "chatgpt";
  disable_response_storage?: boolean;
  api_key?: string;
  status?: RelayCredentialStatus;
  health_score?: number;
  cooldown_until?: Date | null;
}
