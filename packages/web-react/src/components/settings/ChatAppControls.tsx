import type { Agent } from "../../lib/agents";
import type { AppBinding, ChatAppList } from "../../lib/api/chatApps";
import { Button, Switch } from "../ui";
import { ChevronDown } from "lucide-react";
import { readyAgent } from "./chatAppStatus";
import { apps } from "./chatAppPresentation";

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

export function ChatAppControls({
  row, shared, agents, assistantSync, quiet, model, busy, dirty, choice, group, onChoice, onGroup, onSave, onToggle,
}: Props) {
  const p = row.platform;
  const app = apps[p];
  const current = readyAgent(agents, row.agent)?.name ?? "原助手不可用";
  const selected = choice ?? row.agent;
  const unavailable = !readyAgent(agents, selected);
  const privateReply = assistantSync === true ? "主助理（已开启同步）" :
    assistantSync === false ? current : "同步状态暂时未知，请刷新确认";
  const reminders = p === "qq" && shared !== null && !(shared?.bound && shared.available) && row.qqReminders !== undefined;
  return (
    <>
      <div className="space-y-3">
        <label className="block space-y-2">
          默认助手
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
        <div className="space-y-1 break-words text-meta leading-relaxed text-muted">
          {unavailable && <p role="alert" className="text-warning">请选择可用助手，再保存设置或切换模型。</p>}
          <p>当前私聊：{privateReply}。{row.group && `群聊 @：${current}。`}</p>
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
              <p>私聊优先直接发回附件。看到领取链接时，请在 24 小时内登录本人账号取回；过期后可到从简网页会话查看。</p>
              <p>收到重发提示时，可回复“下一份”或“重发第 2 份”，不需要重新生成。群聊不会发私人领取链接。</p>
              <p>材料不全时，按提示补传缺少的附件，也可回复“先分析”或“取消补传”。</p>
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
              <Button disabled={busy || unavailable} variant="primary" onClick={() => onSave(row.model)}>保存设置</Button>
            </>
          )}
          {model && row.model !== model && (
            <Button variant="ghost" disabled={busy || unavailable} onClick={() => onSave(model)}>改用当前模型</Button>
          )}
        </div>
      )}
      <div className="space-y-4 border-t border-border pt-3">
        <p className="break-words text-caption text-muted">下列提醒开关更改后自动保存。{quiet && `主动通知和任务提醒${quiet}，不影响对话和定时提醒。`}</p>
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
              网页任务超过 30 秒，完成时私聊推送标题、结果正文与原会话链接；此渠道的长任务结束后，也会直接推送结果正文（超长或含附件时附链接与取回提示）。受免打扰、平台主动消息权限和会话有效期限制。
            </p>
          </div>
          <Switch checked={row.notify} aria-label="私聊提醒任务完成" disabled={busy} onCheckedChange={(enabled) => onToggle("notify", enabled)} />
        </div>
      </div>
      <div className="oc-surface-recessed space-y-1 rounded-xl p-3 text-meta leading-relaxed text-muted">
        <p>私聊发送 <code>/ping</code> 可测试文字连接，不消耗积分。发送文字后，也可以在从简的会话列表里继续聊。</p>
        <p>长回复可发“继续阅读”。发“查看任务”查编号，再按提示发“查进度”“停止 2”或“取结果 2”。</p>
        {row.lastReply && <p>最近回复：{new Date(row.lastReply).toLocaleString()}</p>}
      </div>
    </>
  );
}
