/** Read-only, pinned-account recovery evidence. A marker proves remote stop,
 * not successful delivery, billable usage or settlement. Missing evidence is
 * unknown; callers must never restart an ambiguous paid invocation. */
import type { BoxCcExecRequest } from "@openclaude/gateway";
import type { BoxExecTransport } from "./boxExecTransport.js";
import { parseBoxTerminalProof, type BoxTerminalProof } from "../../billing/boxTerminalProof.js";

export { parseBoxTerminalProof, type BoxTerminalProof } from "../../billing/boxTerminalProof.js";

const READ_PROOF = String.raw`import os,re,stat,sys
path=sys.argv[1]
if not re.fullmatch(r'/tmp/ocv5-289-proof-[0-9a-f]{24}',path):raise SystemExit(1)
directory=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
 st=os.fstat(directory)
 if not stat.S_ISDIR(st.st_mode) or st.st_uid!=os.getuid() or stat.S_IMODE(st.st_mode)!=0o700:raise SystemExit(1)
 fd=os.open('terminal.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
 try:
  st=os.fstat(fd)
  if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or stat.S_IMODE(st.st_mode)!=0o600 or not 1<=st.st_size<=512:raise SystemExit(1)
  raw=os.read(fd,513)
  if len(raw)!=st.st_size or not raw.endswith(b'\n'):raise SystemExit(1)
  os.write(1,raw)
 finally:os.close(fd)
finally:os.close(directory)`;

export function makeBoxTerminalRead(proofDir: string): BoxCcExecRequest {
  if (!/^\/tmp\/ocv5-289-proof-[0-9a-f]{24}$/.test(proofDir)) {
    throw new Error("BOX_TERMINAL_PATH_INVALID");
  }
  return { command: "/usr/bin/python3", args: ["-I", "-c", READ_PROOF, proofDir],
    cwd: "/tmp", environment: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } };
}

/** May be called in a later HTTP request after resolving the pinned account.
 * A read failure is unknown, not permission to replay a paid invocation. */
export async function readBoxTerminalProof(input: {
  target: { accountId: bigint; exec: Pick<BoxExecTransport, "run"> };
  expectedAccountId: bigint;
  runNonce: string;
  leaseEpoch: string;
  signal?: AbortSignal;
}): Promise<BoxTerminalProof> {
  if (input.target.accountId !== input.expectedAccountId
    || !/^[0-9a-f]{24}$/.test(input.runNonce)
    || !/^[0-9a-f]{32}$/.test(input.leaseEpoch)) {
    throw new Error("BOX_TERMINAL_IDENTITY_INVALID");
  }
  const proofDir = `/tmp/ocv5-289-proof-${input.runNonce}`;
  const result = await input.target.exec.run(makeBoxTerminalRead(proofDir), {
    timeoutMs: 10_000, maxResponseBytes: 1024, signal: input.signal,
  });
  return parseBoxTerminalProof(result.stdout, input);
}
