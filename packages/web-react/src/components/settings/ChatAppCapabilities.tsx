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
    <div className="oc-surface-recessed space-y-1 rounded-xl p-3 text-meta leading-relaxed">
      <div className="font-medium">连接前请确认</div>
      <p className="text-muted">{apps[platform].permission}</p>
    </div>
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
    <section aria-label="渠道自检" className="oc-surface-recessed rounded-xl p-3 text-meta leading-relaxed">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className={issue ? "font-medium text-warning" : "font-medium"}>
            {issue ? "部分功能需要检查" : "功能状态"}
          </div>
          <p className="text-caption text-muted">只查连接和最近记录，不发消息、不消耗积分。</p>
        </div>
        <Button size="sm" disabled={disabled} loading={inspection === "pending"} onClick={onCheck}>
          一键自检
        </Button>
      </div>
      {row.healthAt != null && (
        <p className="mt-1 text-caption text-muted">最近验证：{new Date(row.healthAt).toLocaleString()}</p>
      )}
      {(!!row.pendingFiles || row.recovering) && (
        <div className="mt-2 space-y-1">
          {!!row.pendingFiles && <p>{row.pendingFiles} 份文件可取回。可在原对话发送“重发附件”。</p>}
          {row.recovering && <p>有任务可查询。请在原对话发送“查看任务”。</p>}
          {offline && <p>未连接时，可先到从简网页的原会话查看。</p>}
        </div>
      )}
      {inspection === "failed" && <p className="mt-2 text-warning">自检未完成，请重试。</p>}
      {(inspection === "done" || issue) && (
        <div className="mt-3 space-y-2 border-t border-border pt-2">
          {inspection === "done" && <output className="block text-caption text-muted">
            {offline ? "渠道当前未连接，以下仅供参考。" : "已更新。未验证表示本次连接暂无使用记录。"}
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
            {offline ? "以下为最近记录。恢复连接后可再次自检。" : apps[row.platform].permission}
          </p>}
          {!offline && (needsAttention(health.receive) || needsAttention(health.send)) && (
            <p className="text-caption text-muted">检查附件格式和大小后，可用一张小图私聊重试，再点自检查看结果。</p>
          )}
          {!offline && needsAttention(health.push) && <p className="text-caption text-muted">请检查主动消息权限，或先私聊机器人以更新会话。</p>}
        </div>
      )}
    </section>
  );
}
