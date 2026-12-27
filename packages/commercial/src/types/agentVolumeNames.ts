/** Pure V2 volume names, shared by subscription rows and the Docker driver. */
import { SupervisorError } from "./containerErrors.js";

/** volume 名验证,防止通过 uid 注入非法字符 */
const VOL_NAME_RE = /^agent-u\d+-(workspace|home)$/;

export type VolumePair = {
  workspace: string;
  home: string;
};

export function volumeNamesFor(uid: number): VolumePair {
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new SupervisorError("InvalidArgument", `invalid uid: ${uid}`);
  }
  const workspace = `agent-u${uid}-workspace`;
  const home = `agent-u${uid}-home`;
  // 双重保险(uid 已经过整数校验,但名字拼好后再过一次正则,将来重构不会破防护)
  if (!VOL_NAME_RE.test(workspace) || !VOL_NAME_RE.test(home)) {
    throw new SupervisorError("InvalidArgument", `invalid volume name for uid ${uid}`);
  }
  return { workspace, home };
}
