import type { Agent } from "../../lib/agents";
import type { AppBinding, ChatAppList } from "../../lib/api/chatApps";
import { Button, Switch } from "../ui";
import { ChevronDown } from "lucide-react";
import { apps } from "./chatAppPresentation";

type Props = {
  row: AppBinding;
  shared: ChatAppList["qqShared"];
  agents: Agent[];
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

export function ChatAppControls({
  row, shared, agents, model, busy, dirty, choice, group, onChoice, onGroup, onSave, onToggle,
}: Props) {
  const p = row.platform;
  const app = apps[p];
  const reminders = p === "qq" && shared !== null && !(shared?.bound && shared.available) && row.qqReminders !== undefined;
  return (
    <>
      <div className="space-y-3">
        <label className="block space-y-2">
          默认助手
          <select
            className="min-h-11 w-full rounded-xl border border-border bg-surface px-3 text-body text-fg focus-visible:ring-2 focus-visible:ring-ring"
            value={choice ?? row.agent}
            disabled={busy}
            onChange={(e) => onChoice(e.target.value)}
          >
            {agents.filter((a) => a.ready !== false).map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </label>
        <div className="space-y-1 break-words text-meta leading-relaxed text-muted">
          <p>使用模型：{row.model}</p>
          <p>
            回复方式：{app.reply}
            {p !== "wechat" && "短回复或平台受限时，直接发送普通消息。"}
          </p>
          <p>附件：{app.media}</p>
          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-md font-medium text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [&::-webkit-details-marker]:hidden">
              附件限制与取回方式
              <ChevronDown aria-hidden size={14} className="shrink-0 group-open:rotate-180" />
            </summary>
            <div className="oc-surface-recessed space-y-2 rounded-xl p-3">
              <p>每条消息最多 5 个附件，合计不超过 50 MB。单张图片上限 10 MB，单条语音上限 20 MB。若平台限制更低，以平台为准。</p>
              <p>{app.mediaTip}</p>
              <p>私聊优先直接发回附件。看到领取链接时，请在 15 分钟内登录本人账号取回；过期后可到从简网页会话查看。</p>
              <p>收到重发提示时，回复“重发附件”只会尝试补发未确认的文件。群聊不会发私人领取链接。</p>
            </div>
          </details>
        </div>
      </div>
      {["wecom", "feishu", "dingtalk"].includes(p) && (
        <div className="flex items-center gap-4">
          <div className="flex-1">
            <div>群聊中回复我的 @</div>
            <p className="mt-1 text-caption text-muted">
              仅本人可发起。群成员都能看到回复和附件，私人资料请用私聊。
            </p>
          </div>
          <Switch checked={group ?? row.group} aria-label="群聊中回复我的 @" disabled={busy} onCheckedChange={onGroup} />
        </div>
      )}
      {(dirty || (model && row.model !== model)) && (
        <div className="flex flex-wrap items-center gap-2">
          {dirty && (
            <>
              <span className="mr-auto text-caption text-warning">设置尚未保存</span>
              <Button disabled={busy} variant="primary" onClick={() => onSave(row.model)}>保存设置</Button>
            </>
          )}
          {model && row.model !== model && (
            <Button variant="ghost" disabled={busy} onClick={() => onSave(model)}>改用当前模型</Button>
          )}
        </div>
      )}
      <div className="space-y-4 border-t border-border pt-3">
        <p className="text-caption text-muted">下列提醒开关更改后自动保存。</p>
        {reminders && (
          <div className="flex items-center gap-4">
            <div className="flex-1">
              <div>定时任务与提醒</div>
              <p className="mt-1 text-caption leading-relaxed text-muted">
                触发定时任务或提醒时，私发到已配对的 QQ。受 QQ 主动消息权限限制。
              </p>
            </div>
            <Switch aria-label="定时任务与提醒" disabled={busy} checked={row.qqReminders} onCheckedChange={(enabled) => onToggle("reminders", enabled)} />
          </div>
        )}
        <div className="flex items-center gap-4">
          <div className="flex-1">
            <div>私聊提醒任务完成</div>
            <p className="mt-1 text-caption leading-relaxed text-muted">
              网页任务超过 30 秒，完成时只提醒本人，不发送正文。此渠道的长任务结束后，也会在原渠道私聊提醒，可能附需登录的查看链接。受免打扰、平台主动消息权限和会话有效期限制。
            </p>
          </div>
          <Switch checked={row.notify} aria-label="私聊提醒任务完成" disabled={busy} onCheckedChange={(enabled) => onToggle("notify", enabled)} />
        </div>
      </div>
      <div className="oc-surface-recessed space-y-1 rounded-xl p-3 text-meta leading-relaxed text-muted">
        <p>私聊发送 <code>/ping</code> 可测试文字连接，不消耗积分。发送文字后，也可以在从简的会话列表里继续聊。</p>
        <p>长回复可按提示发送“继续”；任务进行时可发“查进度”或“停止”，完成后可发“取结果”。</p>
        {row.lastReply && <p>最近回复：{new Date(row.lastReply).toLocaleString()}</p>}
      </div>
    </>
  );
}
