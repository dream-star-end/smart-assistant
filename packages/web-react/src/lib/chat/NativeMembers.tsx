import { nativeGroup, nativeMemberLabel, nativeTitle } from "@openclaude/client-core/chat/nativeDelegation";
import type { ChatMessage } from "@openclaude/client-core/chat/model";
import { Badge } from "../../components/ui/Badge";

export function nativeTaskTitle(msg: ChatMessage) {
  const snapshot = nativeGroup(msg);
  return snapshot ? nativeTitle(snapshot) : undefined;
}

/** No invented per-member controls, progress, usage or requested-as-actual model. */
export function NativeMembers({ msg }: { msg: ChatMessage }) {
  const snapshot = nativeGroup(msg);
  if (!snapshot) return null;
  return (
    <div className="space-y-1.5 px-3.5 py-2.5 text-meta text-muted">
      <div className="flex flex-wrap items-center justify-between gap-1 text-caption text-faint">
        <span>底座原生 · 仅查看</span>
        {snapshot.truncated && <span>仅展示部分成员</span>}
      </div>
      {!snapshot.members.length && <span>尚未收到成员回执</span>}
      <ol aria-label="原生子任务" className="space-y-1.5">
        {Array.from(snapshot.members.entries(), ([slot, member]) => {
          const label = nativeMemberLabel(member.state, msg);
          return (
            <li key={slot} className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-body text-fg">子任务 {slot + 1}</span>
              <span className="min-w-0 flex-1 truncate" title={member.actualModel}>{member.actualModel || "模型未回报"}</span>
              <Badge tone={member.state === "failed" ? "danger" : member.state === "completed" ? "success" : "neutral"}>{label}</Badge>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
