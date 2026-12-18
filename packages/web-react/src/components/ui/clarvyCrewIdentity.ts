import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type { SwarmMemberSnapshot } from "@openclaude/protocol/browser";

/** 从简小队：身份只跟随成员，不随列表次序、模型、耗时或实时消息变化。 */
export const crewNames = {
  writer: "墨点",
  developer: "像素",
  operator: "方栈",
  captain: "领航",
  verifier: "校尺",
  scout: "星探",
} as const;
export type DeskKind = keyof typeof crewNames;
type StudioRole = { title: string; short: string; desk: DeskKind };
type MemberIdentity = Pick<SwarmMemberSnapshot, "name" | "agentId" | "role">;

const captain: StudioRole = { title: "统筹协调", short: "统筹", desk: "captain" };
const verifier: StudioRole = { title: "质量校验", short: "校验", desk: "verifier" };
const roles: readonly (StudioRole & { test: RegExp })[] = [
  { test: /coordinator|team-lead|统筹|队长|协调者/i, ...captain },
  { test: /verif|(?:^|[-_.])(?:review|test|check)|auditor|(?:^|[-_.])qa(?:$|[-_.])|质检|校验|审查|审阅|测试/i, ...verifier },
  { test: /gateway|网关|(?:^|[-_.])gw(?:$|[-_.])/i, title: "网关开发", short: "网关", desk: "operator" },
  { test: /web|front|chat|view|page|design|css|(?:^|[-_.])(?:fe|ui|ux)(?:$|[-_.])|前端|交互设计/i, title: "前端执行", short: "前端", desk: "developer" },
  { test: /scout|explor|research|scan|read|search|调研|研究|检索|科研|探索/i, title: "资料调研", short: "调研", desk: "scout" },
  { test: /disk|ops|(?:^|[-_.])(?:db|pg)(?:$|[-_.])|sql|storage|audit|clean|infra|patrol|运维|巡检|数据库/i, title: "巡检执行", short: "巡检", desk: "operator" },
  { test: /api|back|server|route|auth(?!or)|(?:^|[-_.])be(?:$|[-_.])|后端|服务端/i, title: "后端执行", short: "后端", desk: "operator" },
  { test: /integrat|merge|release|ship|deploy|集成|发布/i, title: "集成收口", short: "集成", desk: "developer" },
  { test: /cod(?:er|ing)|program|编程|开发/i, title: "编程开发", short: "开发", desk: "developer" },
  { test: /author|writ|draft|主笔|写作|文案|撰写/i, title: "交付主笔", short: "主笔", desk: "writer" },
];

export function resolveStudioRoleMeta({ name, role, agentId }: MemberIdentity): StudioRole {
  if (role === "coordinator") return captain;
  if (role === "verifier") return verifier;
  if (role === "monitor") return { title: "监控", short: "监控", desk: "operator" };
  if (role === "narrator") return { title: "解说", short: "解说", desk: "writer" };
  // Use the assigned role before the underlying agent: one agent may occupy several seats.
  return roles.find((item) => item.test.test(name))
    ?? (agentId ? roles.find((item) => item.test.test(agentId)) : undefined)
    ?? { title: "协作执行", short: "执行", desk: "writer" };
}

export function crewPostAuthor(agent: string, members?: readonly SwarmMemberSnapshot[]) {
  const key = agent.trim().toLowerCase();
  return members?.find((m) => m.name.toLowerCase() === key);
}

export function liveCrew(members: readonly SwarmMemberSnapshot[]) {
  const live = members.filter((m) => !isArchivedSwarmMember(m));
  const working = live.filter((m) => m.status === "working" && !m.failed);
  const waiting = live.filter((m) => m.status === "waiting" && !m.failed);
  const failed = live.filter((m) => m.failed);
  const faces = working.length ? working : failed.length ? failed : waiting.length ? waiting : live;
  const label = working.length ? "执行中" : failed.length ? "异常" : waiting.length ? "待命" : "已暂停";
  return { live, working, waiting, faces, detail: `${faces.length} 人${label}` };
}
