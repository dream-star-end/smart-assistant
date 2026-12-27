/** Strict terminal journal proof shared by live Box reads and settlement recovery. */
interface BoxTerminalIdentity {
  runNonce: string;
  leaseEpoch: string;
  keeperPid: number;
  cliPid: number;
}
export type BoxTerminalProof = BoxTerminalIdentity & (
  { reason: "worker_complete" | "keeper_stopped"; revision: 1 }
  | { reason: "worker_failed"; revision: 2; workerExitCode: number }
);

export function parseBoxTerminalProof(raw: string, expected: {
  runNonce: string; leaseEpoch: string;
}): BoxTerminalProof {
  if (Buffer.byteLength(raw, "utf8") > 512 || !raw.endsWith("\n")) {
    throw new Error("BOX_TERMINAL_PROOF_INVALID");
  }
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error("BOX_TERMINAL_PROOF_INVALID"); }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("BOX_TERMINAL_PROOF_INVALID");
  }
  const proof = data as Record<string, unknown>;
  const keys = Object.keys(proof).sort().join(",");
  const successShape = keys === "cliPid,keeperPid,leaseEpoch,reason,revision,runNonce"
    && (proof.reason === "worker_complete" || proof.reason === "keeper_stopped")
    && proof.revision === 1;
  const failureShape = keys === "cliPid,keeperPid,leaseEpoch,reason,revision,runNonce,workerExitCode"
    && proof.reason === "worker_failed" && proof.revision === 2
    && Number.isSafeInteger(proof.workerExitCode)
    && Number(proof.workerExitCode) !== 0
    && Number(proof.workerExitCode) >= -255 && Number(proof.workerExitCode) <= 255;
  if ((!successShape && !failureShape)
    || proof.runNonce !== expected.runNonce || proof.leaseEpoch !== expected.leaseEpoch
    || !Number.isSafeInteger(proof.keeperPid) || (proof.keeperPid as number) < 1
    || !Number.isSafeInteger(proof.cliPid) || (proof.cliPid as number) < 1
  ) {
    throw new Error("BOX_TERMINAL_PROOF_INVALID");
  }
  return proof as unknown as BoxTerminalProof;
}
