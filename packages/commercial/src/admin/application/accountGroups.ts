import { getPool } from "../../db/index.js";
import {
  createAccountGroup,
  createRelayCredential,
  deleteAccountGroup,
  deleteRelayCredential,
  getAccountGroup,
  getRelayCredential,
  listAccountGroups,
  listRelayCredentials,
  setAccountGroupModels,
  updateAccountGroup,
  updateRelayCredential,
  type AccountGroupRow,
  type CreateGroupInput,
  type CreateRelayCredentialInput,
  type RelayCredentialRow,
  type UpdateGroupInput,
  type UpdateRelayCredentialInput,
} from "../../account-pool/groups.js";
import { writeAdminAuditBestEffort as bestEffortAudit } from "../auditWrite.js";
import type { AdminAuditCtx } from "../accounts.js";

import {
  credentialSnapshot, groupSnapshot,
  type AdminCreateAccountGroupInput, type AdminPatchAccountGroupInput,
  type AdminCreateRelayCredentialInput, type AdminPatchRelayCredentialInput,
} from "../accountGroups.js";

export type {
  AdminCreateAccountGroupInput, AdminPatchAccountGroupInput,
  AdminCreateRelayCredentialInput, AdminPatchRelayCredentialInput,
} from "../accountGroups.js";

async function ensureModelsExist(modelIds: string[]): Promise<void> {
  if (modelIds.length === 0) return;
  const uniq = [...new Set(modelIds)];
  const res = await getPool().query<{ model_id: string }>(
    "SELECT model_id FROM model_pricing WHERE model_id = ANY($1::text[])",
    [uniq],
  );
  const found = new Set(res.rows.map((r) => r.model_id));
  const missing = uniq.filter((id) => !found.has(id));
  if (missing.length > 0) throw new RangeError(`model_not_found:${missing.join(",")}`);
}

export async function adminListAccountGroups(): Promise<AccountGroupRow[]> {
  return listAccountGroups();
}

export async function adminGetAccountGroup(id: bigint | string): Promise<AccountGroupRow | null> {
  return getAccountGroup(id);
}

export async function adminCreateAccountGroup(
  input: AdminCreateAccountGroupInput,
  ctx: AdminAuditCtx,
): Promise<AccountGroupRow> {
  if (input.models !== undefined) await ensureModelsExist(input.models);
  const row = await createAccountGroup(input as CreateGroupInput);
  await bestEffortAudit(ctx, "account_group.create", `account_group:${row.id}`, null, groupSnapshot(row));
  return row;
}

export async function adminPatchAccountGroup(
  id: bigint | string,
  patch: AdminPatchAccountGroupInput,
  ctx: AdminAuditCtx,
): Promise<AccountGroupRow> {
  const before = await getAccountGroup(id);
  if (!before) throw new RangeError("group_not_found");
  const after = await updateAccountGroup(id, patch as UpdateGroupInput);
  if (!after) throw new RangeError("group_not_found");
  const beforePatch: Record<string, unknown> = {};
  const afterPatch: Record<string, unknown> = {};
  if (patch.label !== undefined) { beforePatch.label = before.label; afterPatch.label = after.label; }
  if (patch.enabled !== undefined) { beforePatch.enabled = before.enabled; afterPatch.enabled = after.enabled; }
  if (patch.priority !== undefined) { beforePatch.priority = before.priority; afterPatch.priority = after.priority; }
  await bestEffortAudit(ctx, "account_group.patch", `account_group:${after.id}`, beforePatch, afterPatch);
  return after;
}

export async function adminSetAccountGroupModels(
  id: bigint | string,
  modelIds: string[],
  ctx: AdminAuditCtx,
): Promise<AccountGroupRow> {
  const before = await getAccountGroup(id);
  if (!before) throw new RangeError("group_not_found");
  await ensureModelsExist(modelIds);
  await setAccountGroupModels(id, modelIds);
  const after = await getAccountGroup(id);
  if (!after) throw new RangeError("group_not_found");
  await bestEffortAudit(
    ctx,
    "account_group.models.set",
    `account_group:${after.id}`,
    { models: before.models },
    { models: after.models },
  );
  return after;
}

export async function adminDeleteAccountGroup(
  id: bigint | string,
  ctx: AdminAuditCtx,
): Promise<boolean> {
  const before = await getAccountGroup(id);
  if (!before) return false;
  const ok = await deleteAccountGroup(id);
  if (ok) {
    await bestEffortAudit(ctx, "account_group.delete", `account_group:${String(id)}`, groupSnapshot(before), null);
  }
  return ok;
}

export async function adminListRelayCredentials(groupId?: bigint | string): Promise<RelayCredentialRow[]> {
  return listRelayCredentials(groupId);
}

export async function adminCreateRelayCredential(
  input: AdminCreateRelayCredentialInput,
  ctx: AdminAuditCtx,
): Promise<RelayCredentialRow> {
  const row = await createRelayCredential(input as CreateRelayCredentialInput);
  await bestEffortAudit(
    ctx,
    "relay_credential.create",
    `relay_credential:${row.id}`,
    null,
    { ...credentialSnapshot(row), api_key: "<redacted>" },
  );
  return row;
}

export async function adminPatchRelayCredential(
  id: bigint | string,
  patch: AdminPatchRelayCredentialInput,
  ctx: AdminAuditCtx,
): Promise<RelayCredentialRow> {
  const before = await getRelayCredential(id);
  if (!before) throw new RangeError("credential_not_found");
  const after = await updateRelayCredential(id, patch as UpdateRelayCredentialInput);
  if (!after) throw new RangeError("credential_not_found");
  const beforePatch: Record<string, unknown> = {};
  const afterPatch: Record<string, unknown> = {};
  for (const key of [
    "label",
    "base_url",
    "model_provider",
    "provider_name",
    "wire_api",
    "preferred_auth_method",
    "disable_response_storage",
    "status",
    "health_score",
    "cooldown_until",
  ] as const) {
    if (patch[key] !== undefined) {
      const b = before[key];
      const a = after[key];
      beforePatch[key] = b instanceof Date ? b.toISOString() : b;
      afterPatch[key] = a instanceof Date ? a.toISOString() : a;
    }
  }
  if (patch.api_key !== undefined) {
    beforePatch.api_key = "<redacted>";
    afterPatch.api_key = "<rotated>";
  }
  await bestEffortAudit(ctx, "relay_credential.patch", `relay_credential:${after.id}`, beforePatch, afterPatch);
  return after;
}

export async function adminDeleteRelayCredential(
  id: bigint | string,
  ctx: AdminAuditCtx,
): Promise<boolean> {
  const before = await getRelayCredential(id);
  if (!before) return false;
  const ok = await deleteRelayCredential(id);
  if (ok) {
    await bestEffortAudit(ctx, "relay_credential.delete", `relay_credential:${String(id)}`, credentialSnapshot(before), null);
  }
  return ok;
}
