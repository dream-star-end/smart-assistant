import { ChevronDown } from "lucide-react";
import type { Agent } from "../../lib/agents";
import type { AppBinding, ChatAppList, ChatPlatform } from "../../lib/api/chatApps";
import { Button, Switch } from "../ui";
import { apps } from "./chatAppPresentation";
import { readyAgent } from "./chatAppStatus";

type Props = {
  row: AppBinding;
  shared: ChatAppList["qqShared"];
  agents: Agent[];
  assistantSync?: boolean;
  quiet?: string;
  model?: string;
  busy: boolean;
  dirty: boolean;
  choice?: string;
  group?: boolean;
  onChoice: (agent: string) => void;
  onGroup: (group: boolean) => void;
  onSave: (model: string) => void;
  onToggle: (action: "notify" | "reminders", enabled: boolean) => void;
};

function ChannelNotifySwitches({
  row,
  reminders,
  quiet,
  busy,
  onToggle,
}: {
  row: AppBinding;
  reminders: boolean;
  quiet?: string;
  busy: boolean;
  onToggle: (action: "notify" | "reminders", enabled: boolean) => void;
}) {
  return (
    <div className="space-y-3.5 border-t border-border pt-3">
      {quiet && (
        <p className="break-words text-caption text-muted">
          当前{quiet}（不影响对话和定时提醒）
        </p>
      )}
      {reminders && (
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div>定时任务与提醒</div>
            <p className="mt-0.5 text-caption text-muted">到期时私发到已配对的 QQ</p>
          </div>
          <Switch
            aria-label="定时任务与提醒"
            disabled={busy}
            checked={row.qqReminders}
            onCheckedChange={(enabled) => onToggle("reminders", enabled)}
          />
        </div>
      )}
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div>私聊提醒任务完成</div>
          <p className="mt-0.5 text-caption text-muted">长任务完成后私聊推送正文与链接</p>
        </div>
        <Switch
          checked={row.notify}
          aria-label="私聊提醒任务完成"
          disabled={busy}
          onCheckedChange={(enabled) => onToggle("notify", enabled)}
        />
      </div>
    </div>
  );
}

function ChannelHelpDetails({ platform }: { platform: ChatPlatform }) {
  const app = apps[platform];
  return (
    <details className="group border-t border-border pt-2">
      <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-2 rounded-md text-meta text-muted transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span>使用说明与限制</span>
        <ChevronDown aria-hidden size={14} className="shrink-0 transition-transform group-open:rotate-180" />
      </summary>
      <div className="oc-surface-recessed mt-2 space-y-2 rounded-xl p-3 text-caption leading-relaxed text-muted">
        <p>
          <span className="font-medium text-fg">回复方式：</span>
          {app.reply}
          {platform !== "wechat" && "短回复或受限时发送普通消息。"}
        </p>
        <p>
          <span className="font-medium text-fg">附件能力：</span>
          {app.media} 每条最多 5 个、合计 50 MB（单图 10 MB、单条语音 20 MB，以平台为准）。{app.mediaTip}
        </p>
        <p>
          <span className="font-medium text-fg">常用指令：</span>
          <code>/ping</code> 测试连接 · 继续阅读 · 查看任务 / 查进度 / 取结果 / 停止 · 重发附件 / 下一份
        </p>
      </div>
    </details>
  );
}

export function ChatAppControls({
  row, shared, agents, assistantSync, quiet, model, busy, dirty, choice, group, onChoice, onGroup, onSave, onToggle,
}: Props) {
  const p = row.platform;
  const current = readyAgent(agents, row.agent)?.name ?? "原助手不可用";
  const selected = choice ?? row.agent;
  const unavailable = !readyAgent(agents, selected);
  const privateReply =
    assistantSync === true ? "主助理" : assistantSync === false ? current : "同步待确认";
  const reminders =
    p === "qq" && shared !== null && !(shared?.bound && shared.available) && row.qqReminders !== undefined;
  const hasGroup = ["wecom", "feishu", "dingtalk"].includes(p);

  return (
    <>
      <div className="space-y-3">
        <label className="block space-y-1.5">
          <span className="text-body font-medium">默认助手</span>
          <select
            className="min-h-11 w-full rounded-xl border border-border bg-surface px-3 text-body text-fg focus-visible:ring-2 focus-visible:ring-ring"
            value={selected}
            aria-invalid={unavailable}
            disabled={busy}
            onChange={(e) => onChoice(e.target.value)}
          >
            {unavailable && <option value={selected} disabled>原助手不可用</option>}
            {agents.filter((a) => a.ready !== false).map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </label>
        {unavailable && (
          <p role="alert" className="text-caption text-warning">请选择可用助手后再保存。</p>
        )}
        <div className="space-y-1.5 text-caption text-muted">
          <p className="break-words">
            当前私聊：{privateReply}
            {row.group && ` · 群聊 @：${current}`}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-all">
              使用模型：<span className="font-mono text-fg">{row.model}</span>
            </span>
            {model && row.model !== model && (
              <Button size="sm" variant="ghost" disabled={busy || unavailable} onClick={() => onSave(model)}>
                改用当前模型
              </Button>
            )}
          </div>
        </div>
      </div>

      {hasGroup && (
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div>群聊中回复我的 @</div>
            <p className="mt-0.5 text-caption text-muted">仅本人可触发，回复与附件群内可见</p>
          </div>
          <Switch checked={group ?? row.group} aria-label="群聊中回复我的 @" disabled={busy} onCheckedChange={onGroup} />
        </div>
      )}

      {dirty && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-caption text-warning">设置尚未保存</span>
          <Button disabled={busy || unavailable} variant="primary" onClick={() => onSave(row.model)}>
            保存设置
          </Button>
        </div>
      )}

      <ChannelNotifySwitches row={row} reminders={reminders} quiet={quiet} busy={busy} onToggle={onToggle} />
      <ChannelHelpDetails platform={p} />

      {row.lastReply && (
        <p className="text-caption text-muted">最近回复：{new Date(row.lastReply).toLocaleString()}</p>
      )}
    </>
  );
}
