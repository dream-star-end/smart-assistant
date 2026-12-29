import type { AppBinding, ChatAbility, ChatAbilityState, ChatPlatform } from "../../lib/api/chatApps";
import { Button } from "../ui";
import { apps } from "./chatAppPresentation";

const abilities: Record<ChatAbility, string> = {
  text: "文字回复",
  receive: "收取附件",
  send: "发送附件",
  stream: "流式回复",
  push: "主动通知",
};
const verdicts: Record<ChatAbilityState, string> = {
  ok: "最近成功",
  failed: "最近失败",
  limited: "受限",
  unsupported: "不支持",
};
const needsAttention = (state?: ChatAbilityState) => state === "failed" || state === "limited";
export const hasCapabilityIssue = (row: AppBinding) =>
  Object.values(row.health ?? {}).some(needsAttention);

export function BeforePairing({ platform }: { platform: ChatPlatform }) {
  return (
    <p className="oc-surface-recessed rounded-xl px-3 py-2.5 text-caption leading-relaxed text-muted">
      {apps[platform].permission}
    </p>
  );
}

export type Inspection = "pending" | "failed" | "done";

export function ChannelCheck({ row, inspection, disabled, onCheck }: {
  row: AppBinding;
  inspection?: Inspection;
  disabled: boolean;
  onCheck: () => void;
}) {
  const health = row.health ?? {};
  const issue = hasCapabilityIssue(row);
  const offline = row.state !== "online";
  return (
    <section aria-label="渠道自检" className="oc-surface-recessed rounded-xl px-3 py-2.5 text-meta leading-relaxed">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className={issue ? "font-medium text-warning" : "font-medium"}>
            {issue ? "部分功能需要检查" : "功能状态"}
          </div>
          {row.healthAt != null && (
            <p className="text-caption text-muted">最近验证：{new Date(row.healthAt).toLocaleString()}</p>
          )}
        </div>
        <Button size="sm" variant="secondary" disabled={disabled} loading={inspection === "pending"} onClick={onCheck}>
          一键自检
        </Button>
      </div>
      {(!!row.pendingFiles || row.recovering) && (
        <div className="mt-2 space-y-1 text-caption text-muted">
          {!!row.pendingFiles && <p>{row.pendingFiles} 份文件可取回（原对话发“重发附件”）。</p>}
          {row.recovering && <p>有进行中任务（原对话发“查看任务”）。</p>}
          {offline && <p>离线时可在网页原会话查看。</p>}
        </div>
      )}
      {inspection === "failed" && <p className="mt-2 text-caption text-warning">自检未完成，请重试。</p>}
      {(inspection === "done" || issue) && (
        <div className="mt-2.5 space-y-2 border-t border-border pt-2">
          {inspection === "done" && <output className="block text-caption text-muted">
            {offline ? "当前离线，以下为上次记录。" : "已更新（未验证表示暂无使用记录）。"}
          </output>}
          <dl className="space-y-1">
            {(Object.keys(abilities) as ChatAbility[]).map((key) => {
              const state = health[key] ?? (key === "stream" && row.platform === "wechat" ? "unsupported" : undefined);
              return (
                <div key={key} className="flex items-center justify-between gap-2">
                  <dt>{abilities[key]}</dt>
                  <dd className={needsAttention(state) ? "text-warning" : state === "ok" && !offline ? "text-success" : "text-muted"}>
                    {state ? verdicts[state] : "未验证"}
                  </dd>
                </div>
              );
            })}
          </dl>
          {issue && <p className="text-caption text-muted">
            {offline ? "恢复连接后可再次自检。" : apps[row.platform].permission}
          </p>}
          {!offline && (needsAttention(health.receive) || needsAttention(health.send)) && (
            <p className="text-caption text-muted">请核对附件格式和大小后重试。</p>
          )}
          {!offline && needsAttention(health.push) && <p className="text-caption text-muted">请检查主动消息权限，或私聊机器人刷新会话。</p>}
        </div>
      )}
    </section>
  );
}
