/**
 * Upload filesystem-ops test injection seam (`_uploadFsOps` / `__setUploadFsOpsForTests`).
 *
 * Lives in `gateway-interface` (L5, `packages/gateway/src/http*.ts`) so `httpMiscHandlers.ts`
 * uses it without importing `server.ts`, while `server.ts` re-exports both symbols unchanged.
 */
import { fchmodSync, fchownSync, linkSync } from 'node:fs'
import type { UploadFsOps } from './gatewayFilePolicy.js'

const defaultUploadFsOps: UploadFsOps = { fchmodSync, fchownSync, linkSync }

export const _uploadFsOps: UploadFsOps = { ...defaultUploadFsOps }

export function __setUploadFsOpsForTests(overrides: Partial<UploadFsOps> | null): void {
  Object.assign(_uploadFsOps, defaultUploadFsOps, overrides ?? {})
}
