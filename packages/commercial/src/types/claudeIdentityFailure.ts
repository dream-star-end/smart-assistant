export type ClaudeIdentityFailureCode =
  | "device_mismatch"
  | "tz_mismatch"
  | "ip_drift"
  | "probe_failed";

export class ClaudeIdentityGuardError extends Error {
  readonly code: ClaudeIdentityFailureCode;
  readonly publicMessage: string;
  constructor(code: ClaudeIdentityFailureCode, detail: string) {
    super(`egress identity check failed: ${code}`);
    this.name = "ClaudeIdentityGuardError";
    this.code = code;
    this.publicMessage = `egress identity check failed: ${code}`;
    this.cause = detail;
  }
}
