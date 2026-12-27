// Compatibility surface. The writer and the admin routes share a single policy.
export {
  SENSITIVE_KEY_RE,
  TOKEN_COUNT_KEY_RE,
  type RedactedMeta,
  redactSensitive,
} from "./auditPayload.js";
