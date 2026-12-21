/**
 * Desktop local project folder bindings (OCV5-1484).
 *
 * The desktop app reports the full `projectId -> local folder` list of one
 * device after every bind/unbind and once local mode is ready; the web reads it
 * back from GET /api/desktop/devices to show which machine holds a project.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { query } from "../db/queries.js";
import { getDesktopFlagSnapshot } from "../desktop/flags.js";
import type { CommercialHttpDeps, RequestContext } from "./handlers.js";
import {
  type DesktopEnrollHandlerOverrides,
  type DesktopProjectRoot,
  loadDesktopUser,
  requestedDevice,
  requireAssembled,
} from "./desktopEnrollHelpers.js";
import { HttpError, readJsonBody, sendJson } from "./util.js";

const MAX_PROJECT_ROOTS = 200; // limit-registered: commercial.desktop_project_roots.max_bindings
const FIELD_LIMITS = { project_id: 64, folder_name: 255, path: 4096 } as const;
const UNSAFE_TEXT = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
// 200 bindings with deep paths outgrow the 64 KiB auth-body default.
const MAX_BODY_BYTES = 1024 * 1024; // limit-registered: commercial.desktop_project_roots.max_body_bytes

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !UNSAFE_TEXT.test(value);
}

export function parseProjectRoots(raw: unknown): DesktopProjectRoot[] {
  if (!Array.isArray(raw) || raw.length > MAX_PROJECT_ROOTS) {
    throw new HttpError(400, "VALIDATION", `project_roots must be an array of at most ${MAX_PROJECT_ROOTS} items`);
  }
  const byProject = new Map<string, DesktopProjectRoot>();
  for (const item of raw) {
    const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const { project_id, folder_name, path } = entry;
    if (!validText(project_id, FIELD_LIMITS.project_id) ||
        !validText(folder_name, FIELD_LIMITS.folder_name) ||
        !validText(path, FIELD_LIMITS.path)) {
      throw new HttpError(400, "VALIDATION", "invalid project_roots entry");
    }
    byProject.set(project_id, { project_id, folder_name, path });
  }
  return [...byProject.values()];
}

export async function handleDesktopProjectRoots(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  const user = await (overrides.loadUser ?? loadDesktopUser)(deps, req);
  const body = ((await readJsonBody(req, MAX_BODY_BYTES)) ?? {}) as Record<string, unknown>;
  const deviceId = requestedDevice(body);
  if (!deviceId) throw new HttpError(400, "VALIDATION", "device_id required");
  const roots = parseProjectRoots(body.project_roots);
  const result = await query<{ id: string }>(
    `UPDATE desktop_devices SET project_roots = $1::jsonb, updated_at = NOW()
      WHERE user_id = $2 AND id = $3::uuid AND revoked_at IS NULL
     RETURNING id::text AS id`,
    [JSON.stringify(roots), user.uid, deviceId],
    overrides.runner,
  );
  const device = result.rows[0];
  if (!device) throw new HttpError(404, "NO_LIVE_DEVICE", "device not found");
  sendJson(res, 200, { ok: true, device_id: device.id, count: roots.length });
}
