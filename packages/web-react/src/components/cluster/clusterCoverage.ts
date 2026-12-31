import type { ClusterNode } from "@openclaude/protocol/browser";
import { formatClusterTime } from "./ClusterInspectorChrome";

type Entry = ClusterNode["logs"][number];

export function skippedCheck(entry: Entry): boolean {
  // Generated scheduler records only. A report quoting the same words is not a skip.
  return entry.kind === "system" && entry.text.endsWith("，跳过定时巡检");
}

function skipCount(entry: Entry): number {
  const grouped = /：此前 (\d+) 轮错过计划时间，跳过定时巡检$/.exec(entry.text);
  return grouped ? Number(grouped[1]) : 1;
}

/** The log is bounded and newest-first. Never infer missing hours from the quota,
 * or present the time a delayed scheduler noticed a gap as its scheduled time. */
export function recentCoverageGap(node: ClusterNode) {
  const skips = node.logs.filter(entry =>
    skippedCheck(entry) && (node.lastRunAt == null || entry.at > node.lastRunAt),
  );
  const latest = skips[0];
  if (!latest) return null;
  const count = skips.reduce((n, entry) => n + skipCount(entry), 0);
  const quota = skips.every(entry => /：今日唤醒已达上限 \(\d+\/\d+\)，跳过定时巡检$/.test(entry.text));
  const overlap = skips.every(entry => entry.text.endsWith("：前一轮仍在执行，跳过定时巡检"));
  const why = quota ? "次数用尽" : overlap ? "前一轮未结束" : "未按计划执行";
  const time = (entry: Entry) => formatClusterTime(entry.at).replace(/:\d{2}$/, "");
  const first = skips[skips.length - 1]!;
  const times = first.at === latest.at ? time(latest) : `${time(first)} 至 ${time(latest)}`;
  return { message: `${why}，记录到 ${count} 轮漏检，结果未知`, times };
}

export function readableSummary(text: string) {
  return text.replace(/^HEARTBEAT_OK(?:（无实质变化）)?$/, "上次执行无新变化");
}
