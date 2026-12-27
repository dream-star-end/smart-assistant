// Compatibility surface. The writer and the admin routes share a single policy.
export {
  type AdminAuditActionSpec,
  ADMIN_AUDIT_ACTIONS,
  type AdminAuditAction,
  isAdminAuditAction,
  auditActionsByKind,
} from "./auditWritePolicy.js";
