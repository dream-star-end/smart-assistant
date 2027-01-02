import type { AssistantClusterSnapshot, ClusterOutcome } from "@openclaude/protocol/browser";
import { ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleDot } from "lucide-react";
import { useRef, useState } from "react";
import type { AuthSession } from "../../lib/types";
import { formatClusterTime } from "./ClusterInspectorChrome";
import { OutcomeDetail } from "./ClusterOutcomeDetail";
import type { useClusterWorkspaceState } from "./useClusterWorkspaceState";

export interface OutcomeProps {
  auth: AuthSession;
  snapshot: AssistantClusterSnapshot;
  busy: boolean;
  runMutation: ReturnType<typeof useClusterWorkspaceState>["runMutation"];
  onNode: (id: string) => void;
  onRead: (jobId: string) => void;
  onRefresh: () => void;
}

type State = ClusterOutcome["state"];
type Filter = State | "active";

const states = {
  open: { label: "待处理", icon: CircleDashed, color: "text-muted" },
  following: { label: "跟进中", icon: CircleDot, color: "text-accent" },
  verify: { label: "待复验", icon: CircleCheck, color: "text-warning" },
  closed: { label: "已销项", icon: CircleCheck, color: "text-success" },
};

function OutcomeState({ item }: { item: ClusterOutcome }) {
  const state = states[item.state];
  const attention =
    item.state !== "closed" &&
    (item.ticket?.status === "blocked" || ["failure", "alert", "escalate"].includes(item.kind));
  const Icon = attention ? CircleAlert : state.icon;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 text-meta font-medium ${attention ? "text-warning" : state.color}`}
    >
      <Icon aria-hidden size={14} />
      {state.label}
    </span>
  );
}

export function ClusterOutcomes(props: OutcomeProps) {
  const { snapshot } = props;
  const all = snapshot.outcomes ?? [];
  const [filter, setFilter] = useState<Filter>("active");
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLHeadingElement>(null);
  const stats = snapshot.outcomeStats;
  const count = (state: State) =>
    stats?.[state] ?? all.filter((item) => item.state === state).length;
  const active = count("open") + count("following") + count("verify");
  // Retain the server's urgency order (including blocked tickets).
  const filtered = all.filter((item) =>
    filter === "active" ? item.state !== "closed" : item.state === filter,
  );
  const detail = all.find((item) => item.id === selected);
  const name = (id: string) => snapshot.nodes.find((n) => n.id === id)?.name ?? "历史岗位";
  return (
    <section className="mb-6" aria-label="行动清单">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 ref={header} tabIndex={-1} className="text-title font-semibold text-fg">
            行动清单
          </h2>
          {stats && (
            <p className="mt-1 text-meta tabular-nums text-muted">
              {stats.reports} 条报告 · {active} 件未完成 · {stats.closed} 件已销项
              {stats.merged > 0 && ` · 合并重复 ${stats.merged} 条`}
            </p>
          )}
        </div>
        <select
          className="oc-field-control min-h-11 max-w-full rounded-lg px-3 text-base text-fg sm:min-h-8 md:text-meta"
          aria-label="按事件状态筛选"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value as Filter);
            setExpanded(false);
          }}
        >
          <option value="active">未完成 · {active}</option>
          {(["open", "following", "verify", "closed"] as const).map((state) => (
            <option value={state} key={state}>
              {states[state].label} · {count(state)}
            </option>
          ))}
        </select>
      </div>
      <div className="oc-surface-card divide-y divide-border rounded-2xl">
        {!filtered.length && (
          <p className="p-4 text-meta text-muted">
            {filter === "active" ? "暂无待跟进事项" : "没有符合条件的事项"}
          </p>
        )}
        {(expanded ? filtered : filtered.slice(0, 3)).map((item) => {
          const owner = name(item.ownerNodeId);
          const next = item.state === "closed" ? item.evidence : item.nextStep;
          return (
            <button
              key={item.id}
              type="button"
              aria-haspopup="dialog"
              className="group flex w-full min-w-0 items-center gap-2 p-3 text-left first:rounded-t-2xl last:rounded-b-2xl hover:bg-hover sm:gap-4 sm:px-5"
              onClick={(e) => {
                trigger.current = e.currentTarget;
                setSelected(item.id);
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-4">
                <span className="flex min-w-0 items-center gap-2 sm:shrink-0">
                  <OutcomeState item={item} />
                  <span className="truncate text-caption text-muted sm:hidden">{owner}</span>
                </span>
                <span className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                  <strong className="line-clamp-2 text-body font-semibold text-fg group-hover:text-accent sm:line-clamp-1">
                    {item.title}
                  </strong>
                  <span className="line-clamp-1 text-meta text-muted">
                    {next
                      ? `${item.state === "closed" ? "复验" : "下一步"}：${next}`
                      : item.summary}
                  </span>
                </span>
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-caption tabular-nums text-muted sm:max-w-[35%] sm:flex-col sm:items-end">
                  <span className="hidden max-w-full truncate text-meta text-fg sm:block">
                    {owner}
                  </span>
                  <span>
                    {item.count} 条报告 · {formatClusterTime(item.updatedAt).replace(/:\d{2}$/, "")}
                  </span>
                </span>
              </span>
              <ChevronRight
                size={16}
                aria-hidden
                className="shrink-0 text-faint group-hover:text-accent"
              />
            </button>
          );
        })}
        {filtered.length > 3 && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="min-h-11 w-full rounded-b-2xl text-meta font-medium text-accent hover:bg-hover"
          >
            {expanded ? "收起" : `查看全部 ${filtered.length} 件`}
          </button>
        )}
      </div>
      {filter === "closed" && count("closed") > filtered.length && (
        <p className="mt-2 text-caption text-muted">仅显示最近 {filtered.length} 件销项记录。</p>
      )}
      {detail && (
        <OutcomeDetail
          {...props}
          key={detail.id}
          item={detail}
          name={name}
          stateLabel={states[detail.state].label}
          onDismiss={() => setSelected(null)}
          restoreFocus={() =>
            (trigger.current?.isConnected ? trigger.current : header.current)?.focus()
          }
        />
      )}
    </section>
  );
}
