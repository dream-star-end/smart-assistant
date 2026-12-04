/**
 * 侧栏运行中置顶：组内会话、真实项目区的稳定比较，以及「最近」视图时间分桶。
 * 不新建「运行中」分组、不把会话搬出所属项目；default / 已归档的区位由拍平层固定。
 */
import type { Session } from "../../lib/types";

export function compareByUpdatedDesc(
  a: { id: string; updatedAt: string },
  b: { id: string; updatedAt: string },
): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  // 时间相同按 id，避免同毫秒时在多次拍平之间对调。
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function compareSessionsRunningThenUpdated(
  a: { id: string; updatedAt: string },
  b: { id: string; updatedAt: string },
  runningIds: ReadonlySet<string>,
): number {
  const ar = runningIds.has(a.id);
  const br = runningIds.has(b.id);
  if (ar !== br) return ar ? -1 : 1;
  return compareByUpdatedDesc(a, b);
}

export function sortSessionsRunningThenUpdated<T extends { id: string; updatedAt: string }>(
  list: readonly T[],
  runningIds: ReadonlySet<string>,
): T[] {
  return list.slice().sort((a, b) => compareSessionsRunningThenUpdated(a, b, runningIds));
}

/**
 * 含运行中会话的真实项目稳定上浮：有运行的保持原相对序排在前面，其余保持原相对序。
 * 调用方只应传入真实项目（不含虚拟 default）。
 */
export function partitionProjectsRunningFirst<T extends { id: string }>(
  projects: readonly T[],
  hasRunning: (projectId: string) => boolean,
): T[] {
  const running: T[] = [];
  const rest: T[] = [];
  for (const p of projects) {
    if (hasRunning(p.id)) running.push(p);
    else rest.push(p);
  }
  return running.length === 0 ? (projects as T[]) : running.concat(rest);
}

/**
 * 按活跃度分档稳定上浮真实项目：分值越高越靠前（例如：含运行中 = 2 > 仅含刚完成未读 = 1 > 其余 = 0），
 * 同档内严格保持传入的相对顺序；已满足序时不产生新数组。
 */
export function partitionProjectsActiveFirst<T extends { id: string }>(
  projects: readonly T[],
  getScore: (projectId: string) => number,
): T[] {
  if (projects.length <= 1) return projects as T[];
  const scored = projects.map((project, index) => ({
    project,
    index,
    score: getScore(project.id),
  }));
  let alreadyOrdered = true;
  for (let i = 1; i < scored.length; i += 1) {
    if (scored[i - 1]!.score < scored[i]!.score) {
      alreadyOrdered = false;
      break;
    }
  }
  if (alreadyOrdered) return projects as T[];
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map((entry) => entry.project);
}

const RECENCY_BUCKET_ORDER = ["今天", "昨天", "近 7 天", "更早"] as const;
type RecencyBucketLabel = (typeof RECENCY_BUCKET_ORDER)[number];

/**
 * 按本地日期把会话分成「今天」「昨天」「近 7 天」「更早」四个非空桶。
 * 桶内严格保持输入顺序（调用方按运行中优先 + updatedAt 倒序排好）。
 */
export function groupSessionsByRecency(
  sessions: readonly Session[],
  nowMs: number = Date.now(),
): [string, Session[]][] {
  if (sessions.length === 0) return [];
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const startOfLast7Days = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();

  const buckets: Record<RecencyBucketLabel, Session[]> = {
    今天: [],
    昨天: [],
    "近 7 天": [],
    更早: [],
  };

  for (const session of sessions) {
    const ts = Date.parse(session.updatedAt);
    if (!Number.isFinite(ts)) {
      buckets["更早"].push(session);
    } else if (ts >= startOfToday) {
      buckets["今天"].push(session);
    } else if (ts >= startOfYesterday) {
      buckets["昨天"].push(session);
    } else if (ts >= startOfLast7Days) {
      buckets["近 7 天"].push(session);
    } else {
      buckets["更早"].push(session);
    }
  }

  const out: [string, Session[]][] = [];
  for (const label of RECENCY_BUCKET_ORDER) {
    if (buckets[label].length > 0) {
      out.push([label, buckets[label]]);
    }
  }
  return out;
}
