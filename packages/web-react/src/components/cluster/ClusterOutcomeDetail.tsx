import type { ClusterOutcome, ClusterOutcomeRequest } from "@openclaude/protocol/browser";
import { ArrowUpRight, FileCheck2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { updateClusterOutcome } from "../../lib/assistantClusterApi";
import { isTaskboardEnabled } from "../../lib/taskboardFeature";
import { TICKET_STATUS_LABEL, type TicketStatus } from "../../lib/taskboardModel";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { Textarea } from "../ui/Textarea";
import { formatClusterTime } from "./ClusterInspectorChrome";
import { ClusterOutcomeTicket } from "./ClusterOutcomeTicket";
import type { OutcomeProps } from "./ClusterOutcomes";

interface DetailProps extends OutcomeProps {
  item: ClusterOutcome;
  name: (id: string) => string;
  stateLabel: string;
  onDismiss: () => void;
  restoreFocus: () => void;
}

type Change = Omit<ClusterOutcomeRequest, "id" | "expectedVersion">;
type Submit = (change: Change) => Promise<boolean>;

const errors = new Map([
  ["CLUSTER_OUTCOME_CONFLICT", "事件已有更新，请核对最新内容后再操作。"],
  ["CLUSTER_OUTCOME_NOT_FOUND", "事件已发生变化，请刷新后重试。"],
  ["CLUSTER_OUTCOME_INVALID_STATE", "当前状态不支持此操作，请核对最新进度。"],
  ["CLUSTER_OUTCOME_BOARD_UNAVAILABLE", "暂时无法访问任务面板。"],
  ["CLUSTER_OUTCOME_TICKET_NOT_FOUND", "找不到该任务或你没有访问权限。"],
  ["CLUSTER_OUTCOME_TICKET_OPEN", "关联任务尚未完成，暂不能销项。"],
  ["CLUSTER_OUTCOME_EVIDENCE_REQUIRED", "请填写复验依据后再销项。"],
  ["CLUSTER_OUTCOME_OWNER_INVALID", "责任岗位不可用，请重新选择。"],
]);

// Never replay a write on a newer snapshot; the owner must review it first.
export function useOutcomeUpdate({
  auth, item, busy, runMutation, onRefresh,
}: Pick<DetailProps, "auth" | "item" | "busy" | "runMutation" | "onRefresh">) {
  const lock = useRef(false);
  const activeAuth = useRef<typeof auth | null>(null);
  const [failure, setFailure] = useState("");
  const [pending, setPending] = useState(false);
  useLayoutEffect(() => {
    activeAuth.current = auth;
    return () => {
      activeAuth.current = null;
    };
  }, [auth]);
  const submit: Submit = async (change) => {
    if (lock.current || busy) return false;
    const epoch = auth.snapshot().epoch;
    const owned = () => activeAuth.current === auth && auth.snapshot().epoch === epoch;
    lock.current = true;
    setPending(true);
    setFailure("");
    try {
      const result = await runMutation(async () => {
        try {
          return await updateClusterOutcome(auth, {
            id: item.id,
            expectedVersion: item.version,
            ...change,
          });
        } catch (error) {
          const err = error as { code?: string; message?: string } | null;
          const message =
            errors.get(err?.code ?? err?.message ?? "") ?? "未能确认操作结果，请核对最新状态。";
          if (owned()) {
            setFailure(message);
            onRefresh();
          }
          throw new Error(message);
        }
      });
      return !!result && owned();
    } finally {
      lock.current = false;
      if (owned()) setPending(false);
    }
  };
  return { submit, failure, disabled: pending || busy };
}

function TicketBinding({
  item,
  disabled,
  submit,
  available,
}: {
  item: ClusterOutcome;
  disabled: boolean;
  submit: Submit;
  available: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  if (!item.ticket) return null;
  const { identifier, title, status } = item.ticket;
  const label = Object.hasOwn(TICKET_STATUS_LABEL, status)
    ? TICKET_STATUS_LABEL[status as TicketStatus]
    : "状态未知";
  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5 text-body">
      <div className="min-w-0 flex-1">
        {available && status !== "unavailable" ? (
          <a
            href={`/board?ticket=${encodeURIComponent(identifier)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 max-w-full items-center gap-1 break-all font-medium text-accent hover:underline sm:min-h-8"
          >
            {identifier}
            <ArrowUpRight aria-hidden size={14} />
          </a>
        ) : (
          identifier
        )}
        <span className="ml-2 text-meta text-muted">{label}</span>
        <p className="text-meta">{title}</p>
      </div>
      {item.state !== "closed" &&
        (confirm ? (
          <div className="flex w-full flex-wrap items-center gap-1">
            <span className="mr-auto text-meta text-muted">仅解除关联，不修改任务。</span>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button size="sm" disabled={disabled} onClick={() => void submit({ action: "unlink" })}>
              确认解除
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setConfirm(true)}>
            解除关联
          </Button>
        ))}
    </div>
  );
}

function Progress({
  item,
  snapshot,
  disabled,
  submit,
}: Pick<DetailProps, "item" | "snapshot"> & {
  disabled: boolean;
  submit: Submit;
}) {
  const [choice, setChoice] = useState<{ version: number; owner: string }>();
  const owner = choice?.version === item.version ? choice.owner : item.ownerNodeId;
  const [confirmed, setConfirmed] = useState(item.version);
  const evidenceId = useId();
  const [evidence, setEvidence] = useState("");
  if (item.state === "closed")
    return (
      <section className="space-y-2">
        <h3 className="text-section font-semibold text-fg">复验依据</h3>
        <p className="whitespace-pre-wrap text-body">{item.evidence || "暂无记录"}</p>
        <Button size="sm" disabled={disabled} onClick={() => void submit({ action: "reopen" })}>
          重新打开
        </Button>
      </section>
    );
  const stale = !!evidence.trim() && confirmed !== item.version;
  const canVerify = !item.ticket || item.ticket.status === "done";
  const verify = item.state === "verify";
  const owners = snapshot.nodes.filter((n) => !n.isHub && n.status !== "paused");
  const changed = owner !== item.ownerNodeId;
  const showFollow = changed || item.state === "open" || (verify && !item.ticket);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-section font-semibold text-fg">责任岗位</span>
          <select
            value={owner}
            disabled={disabled}
            onChange={(e) => setChoice({ version: item.version, owner: e.target.value })}
            aria-label="责任岗位"
            className="oc-field-control min-h-11 min-w-0 flex-1 rounded-lg px-2 text-base text-fg sm:min-h-8 md:text-meta"
          >
            {!owners.some((o) => o.id === item.ownerNodeId) && (
              <option disabled value={item.ownerNodeId}>
                请选择岗位
              </option>
            )}
            {owners.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        {showFollow && (
          <Button
            size="sm"
            variant={verify ? "ghost" : "primary"}
            disabled={disabled || !owners.some((o) => o.id === owner)}
            onClick={() => void submit({ action: "follow", ownerNodeId: owner })}
          >
            {changed ? "更新责任岗" : verify ? "退回跟进" : "开始跟进"}
          </Button>
        )}
      </div>
      {!canVerify ? (
        <p className="text-meta text-muted">
          {item.ticket?.status === "unavailable"
            ? "暂时无法核实任务状态，不能销项。"
            : "关联任务完成后进入待复验，不会自动销项。"}
        </p>
      ) : verify ? (
        <div className="space-y-2">
          <label htmlFor={evidenceId} className="block space-y-1.5">
            <span className="text-section font-semibold">复验依据</span>
            <Textarea
              id={evidenceId}
              rows={3}
              maxLength={1000}
              value={evidence}
              disabled={disabled}
              onChange={(e) => {
                if (!evidence.trim()) setConfirmed(item.version);
                setEvidence(e.target.value);
              }}
              placeholder="记录复验方法、结果或证据链接"
            />
          </label>
          {stale && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-meta text-warning">记录有更新，复验草稿已保留。</span>
              <Button size="sm" disabled={disabled} onClick={() => setConfirmed(item.version)}>
                已核对最新记录
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={disabled || changed || stale || !evidence.trim()}
              onClick={() => void submit({ action: "close", evidence: evidence.trim() })}
            >
              <FileCheck2 size={14} aria-hidden />
              确认复验通过并销项
            </Button>
            <span className="text-caption text-muted">只销项，不更改任务。</span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={disabled || changed}
            onClick={() => void submit({ action: "verify" })}
          >
            标记待复验
          </Button>
          <span className="text-caption text-muted">只记录进度，不自动执行。</span>
        </div>
      )}
    </section>
  );
}

export function OutcomeDetail(props: DetailProps) {
  const { item, name, stateLabel, snapshot, auth, onDismiss, onNode, onRead, restoreFocus } = props;
  const { disabled, failure, submit } = useOutcomeUpdate(props);
  const available = !!snapshot.outcomeBoardAvailable && isTaskboardEnabled();
  const unread = snapshot.receipts?.find(
    (r) =>
      r.nodeId === item.latestNodeId &&
      r.directRunId === item.latestRunId &&
      r.directJobId &&
      r.state === "pending",
  );
  const canViewSource = snapshot.nodes.some((n) => n.id === item.latestNodeId);
  const heading = useRef<HTMLDivElement>(null);
  return (
    <Modal
      open
      size="lg"
      onOpenChange={(open) => !open && onDismiss()}
      title={<span className="[overflow-wrap:anywhere]">{item.title}</span>}
      description={`${stateLabel} · ${item.count} 条报告${item.merged ? ` · 其中 ${item.merged} 条重复` : ""}`}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        restoreFocus();
      }}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        heading.current?.focus();
      }}
      bodyClassName="select-text space-y-4 [overflow-wrap:anywhere]"
    >
      <div className="space-y-2 text-body outline-none" tabIndex={-1} ref={heading}>
        {item.nextStep && item.state !== "closed" && (
          <p className="rounded-xl bg-accent-soft px-3 py-2 text-fg">
            <strong className="mr-2 font-medium text-accent">下一步</strong>
            {item.nextStep}
          </p>
        )}
        {item.summary !== item.title && (
          <p className="whitespace-pre-wrap leading-relaxed">{item.summary}</p>
        )}
        <div className="flex flex-wrap items-center gap-1 text-meta text-muted">
          <span>{formatClusterTime(item.updatedAt)}</span>
          <Button
            size="sm"
            variant="link"
            className="h-auto min-h-11 min-w-0 max-w-full whitespace-normal px-1 text-left text-meta sm:min-h-8"
            disabled={!canViewSource}
            onClick={() => {
              onDismiss();
              onNode(item.latestNodeId);
            }}
          >
            查看来源岗位 · {name(item.latestNodeId)}
          </Button>
          {unread?.directJobId && (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => onRead(unread.directJobId!)}
            >
              此条标为已读
            </Button>
          )}
        </div>
      </div>
      {failure && (
        <p role="alert" className="text-meta text-warning">
          {failure}
        </p>
      )}
      {(item.ticket || item.state !== "closed") && (
        <section className="space-y-2 border-t border-border pt-3">
          <h3 className="text-section font-semibold">关联任务</h3>
          {item.ticket ? (
            <TicketBinding
              key={item.version}
              item={item}
              disabled={disabled}
              submit={submit}
              available={available}
            />
          ) : available ? (
            <ClusterOutcomeTicket
              auth={auth}
              outcome={item}
              onLink={(identifier) => submit({ action: "link", identifier })}
              busy={disabled}
            />
          ) : (
            <p className="text-meta text-muted">当前环境无法关联看板</p>
          )}
        </section>
      )}
      <div className="border-t border-border pt-3">
        <Progress
          key={item.state}
          item={item}
          snapshot={snapshot}
          disabled={disabled}
          submit={submit}
        />
      </div>
      <details className="border-t border-border text-meta">
        <summary className="min-h-11 cursor-pointer py-3 font-medium">
          跟进记录 · 最近 {item.history.length} 条
        </summary>
        {item.topic && <p className="mb-2 text-caption text-muted">事件编号：{item.topic}</p>}
        <ol className="divide-y divide-border">
          {item.history.map((entry, index) => (
            <li key={`${entry.at}:${index}`} className="space-y-1 py-2">
              <div className="flex flex-wrap gap-x-2 text-caption text-muted">
                <span>{formatClusterTime(entry.at)}</span>
                <strong className="font-medium text-fg">{entry.label}</strong>
                {entry.nodeId && <span>{name(entry.nodeId)}</span>}
              </div>
              {entry.text && <p className="whitespace-pre-wrap">{entry.text}</p>}
            </li>
          ))}
        </ol>
      </details>
    </Modal>
  );
}
