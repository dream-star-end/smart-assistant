/** Immutable V2/V3/V5 naming and label contracts; no driver or supervisor boot. */
import type { RuntimeChannel } from "../runtimeChannel.js";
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

/** managed label,GC / orphan reconcile 用 */
export const V3_MANAGED_LABEL_KEY = "com.openclaude.v3.managed";
export const V3_UID_LABEL_KEY = "com.openclaude.v3.uid";

/** P1a:runtime channel label —— docker 层区分 v3/v5 容器,供 orphan reconcile 等按 channel 过滤。 */
export const RUNTIME_CHANNEL_LABEL_KEY = "com.openclaude.runtime_channel";

/** 全部 5 个 per-user 卷的 role 键(= 卷名中缀);顺序即 ensureV3Volumes 建卷顺序。 */
export const V3_VOLUME_ROLES = [
  "data",
  "proj",
  "codex",
  "userlocal",
  "userconfig",
] as const;
export type V3VolumeRole = (typeof V3_VOLUME_ROLES)[number];

export function volumeNameForChannel(
  channel: RuntimeChannel,
  role: V3VolumeRole,
  uid: number,
): string {
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new SupervisorError("InvalidArgument", `invalid uid: ${uid}`);
  }
  return `oc-${channel}-${role}-u${uid}`;
}
