import { useEffect, useState } from "react";
import type { Agent } from "../../lib/agents";
import type { AppBinding, ChatNotificationPrefs } from "../../lib/api/chatApps";

export function readyAgent(agents: Agent[], id: string) {
  return agents.find((a) => a.id === id && a.ready !== false);
}

type Quiet = ChatNotificationPrefs["quiet"];
export function quietUntil(quiet: Quiet, now: Date) {
  if (!quiet) return;
  const { zone, start, end } = quiet;
  try {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(now);
    const muted = start < end ? start <= time && time < end : start > end && (start <= time || time < end);
    if (muted) return `免打扰至 ${end}${zone === Intl.DateTimeFormat().resolvedOptions().timeZone ? "" : `（${zone}）`}`;
  } catch { /* An unsupported time zone is not proof of silence. */ }
}

export function useQuietHours(quiet: Quiet) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!quiet) return;
    let timer: number;
    function update() {
      window.clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      tick((n) => n + 1);
      timer = window.setTimeout(update, 60000 - Date.now() % 60000);
    }
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [quiet]);
  return quietUntil(quiet, new Date());
}

// Keep the list scannable on phones. Details show all recovery actions.
export function channelHint(
  row: AppBinding, agents: Agent[], sync?: boolean, prefs?: ChatNotificationPrefs, quiet?: string,
) {
  if (!row.verified || row.state !== "online") return;
  const agent = readyAgent(agents, row.agent);
  if (!agent) return "原助手不可用";
  if (row.pendingFiles) return `${row.pendingFiles} 份文件可取回`;
  if (row.health?.receive === "failed") return "上次收取附件失败";
  if (row.health?.send === "failed") return "上次发送附件失败";
  if (row.recovering) return "有任务可查询";
  if (Object.values(row.health ?? {}).some((v) => v === "failed" || v === "limited")) return "部分功能受限";
  const role = prefs?.primary === row.platform ? "首选通知" : prefs?.backup === row.platform ? "备用通知" : "";
  if (role || (quiet && row.notify)) return [role, quiet].filter(Boolean).join(" · ");
  return sync === true ? "私聊用主助理" : sync === false ? agent.name : "私聊同步状态待确认";
}
