import type { ClusterOutcome } from "@openclaude/protocol/browser";
import { ChevronRight, CircleCheck, PanelsTopLeft, Gauge } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { useOutcomeUpdate } from "./ClusterOutcomeDetail";
import { ClusterOutcomes, type OutcomeProps } from "./ClusterOutcomes";

type Review = NonNullable<ClusterOutcome["review"]>;
type ReviewItem = ClusterOutcome & { review: Review };
type Metric = Extract<Review, { kind: "metric" }>;

// The server owns the decision. Do not turn alerts, task states or arbitrary
// report wording into approval requests in the browser.
function needsReview(item: ClusterOutcome): item is ReviewItem {
  const r = item.review;
  return (
    item.state !== "closed" &&
    (r?.kind === "ui" || (r?.kind === "metric" && (r.regressed || r.missed)))
  );
}

function label(r: Review) {
  if (r.kind === "ui") return "界面变化";
  if (r.missed) return r.regressed ? "指标退步且未达标" : "指标未达标";
  return "指标退步";
}

function value(n: number, unit: string) {
  return `${n}${unit === "%" || unit === "％" ? "" : " "}${unit}`;
}

function difference(n: number, unit: string) {
  // 99.8% → 98.5% is a fall of 1.3 percentage points, not 1.3 percent.
  return value(Number(Math.abs(n).toPrecision(12)), ["%", "％"].includes(unit) ? "个百分点" : unit);
}

function metricChange({ before, after, unit }: Metric) {
  if (after === before) return "与修改前相同";
  return `${after > before ? "增加" : "减少"} ${difference(after - before, unit)}`;
}

function Comparison({ review }: { review: Review }) {
  const metric = review.kind === "metric" ? review : null;
  return (
    <div className="oc-surface-recessed rounded-xl p-3 tabular-nums">
      <dl className={metric ? "grid grid-cols-2 gap-3" : "space-y-3"}>
        {(["before", "after"] as const).map((side) => (
          <div className="min-w-0" key={side}>
            <dt className="text-caption text-muted">{side === "before" ? "修改前" : "修改后"}</dt>
            <dd className="mt-1 whitespace-pre-wrap text-body font-medium text-fg">
              {metric ? value(metric[side], metric.unit) : review[side]}
            </dd>
          </div>
        ))}
      </dl>
      {metric && (
        <div className="mt-3 space-y-1 border-t border-border pt-2 text-meta">
          <p>{metricChange(metric)}</p>
          {metric.target !== undefined && (
            <p>
              目标 {metric.better === "lower" ? "≤" : "≥"} {value(metric.target, metric.unit)}
              {metric.missed
                ? ` · 还差 ${difference(metric.after - metric.target, metric.unit)}`
                : " · 仍达标"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

interface ReviewProps extends OutcomeProps {
  item: ReviewItem;
  stale: boolean;
  onDismiss: () => void;
  restoreFocus: () => void;
}

function ReviewSheet(props: ReviewProps) {
  const { item, snapshot, stale, onDismiss, restoreFocus, onNode } = props;
  const { review } = item;
  const { submit, failure, disabled } = useOutcomeUpdate(props);
  const source = snapshot.nodes.find((n) => n.id === item.latestNodeId);
  const decide = async (action: "return" | "accept") => {
    if (!stale && (await submit({ action }))) onDismiss();
  };
  const primary = review.kind === "ui" ? "accept" : "return";
  const choices =
    primary === "accept" ? (["return", "accept"] as const) : (["accept", "return"] as const);
  return (
    <Modal
      open
      title={
        <span className="[overflow-wrap:anywhere]">
          {review.kind === "ui" ? label(review) : review.name}
        </span>
      }
      description={review.kind === "metric" ? label(review) : "请对比修改前后的界面"}
      onOpenChange={(open) => !open && onDismiss()}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        restoreFocus();
      }}
      bodyClassName="select-text space-y-3 [overflow-wrap:anywhere]"
      footer={
        stale ? (
          <Button onClick={onDismiss}>返回查看最新变化</Button>
        ) : (
          choices.map((action) => (
            <Button
              key={action}
              variant={action === primary ? "primary" : "secondary"}
              disabled={disabled}
              onClick={() => void decide(action)}
            >
              {action === "accept" ? "认可变化" : "继续优化"}
            </Button>
          ))
        )
      }
    >
      <Comparison review={review} />
      <p className="whitespace-pre-wrap text-body leading-relaxed text-fg">{review.impact}</p>
      {source && (
        <Button
          variant="link"
          size="sm"
          className="h-auto min-h-11 max-w-full whitespace-normal px-0 text-left text-meta sm:min-h-8"
          onClick={() => {
            onDismiss();
            onNode(source.id);
          }}
        >
          查看来源岗位 · {source.name}
        </Button>
      )}
      {(failure || stale) && (
        <p role="alert" className="text-meta text-warning">
          {failure || "内容已更新，请重新查看。"}
        </p>
      )}
    </Modal>
  );
}

export function ClusterExperienceReviews(props: OutcomeProps) {
  const { snapshot } = props;
  const [showRecords, setShowRecords] = useState(false);
  const [selected, setSelected] = useState<Pick<ClusterOutcome, "id" | "version">>();
  const header = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = (snapshot.outcomes ?? []).filter(needsReview);
  const current = items.find((item) => item.id === selected?.id);
  // If a decision was taken elsewhere, don't reopen it on a later recurrence.
  useEffect(() => {
    if (selected && !current) setSelected(undefined);
  }, [selected, current]);
  return (
    <section aria-label="需要你看" className="mb-5">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h2
          ref={header}
          tabIndex={-1}
          className="flex items-center gap-2 text-title font-semibold text-fg"
        >
          {items.length ? (
            `需要你看 · ${items.length}`
          ) : (
            <>
              <CircleCheck aria-hidden size={17} className="text-success" />
              暂无需要你确认的变化
            </>
          )}
        </h2>
        {!!snapshot.outcomes?.length && (
          <Button
            variant="link"
            size="sm"
            className="min-h-11 px-0 text-meta"
            aria-expanded={showRecords}
            onClick={() => setShowRecords((v) => !v)}
          >
            {showRecords ? "收起后台记录" : "查看后台记录"}
          </Button>
        )}
      </div>
      {items.length > 0 && (
        <div className="oc-surface-card mt-1 divide-y divide-border rounded-2xl">
          {items.map(({ id, review, version }) => {
            const Icon = review.kind === "ui" ? PanelsTopLeft : Gauge;
            return (
              <button
                type="button"
                key={id}
                aria-haspopup="dialog"
                onClick={(e) => {
                  trigger.current = e.currentTarget;
                  setSelected({ id, version });
                }}
                className="flex min-h-11 w-full items-center gap-3 p-4 text-left first:rounded-t-2xl last:rounded-b-2xl hover:bg-hover"
              >
                <span className="grid min-w-0 flex-1 gap-1.5 [overflow-wrap:anywhere]">
                  <span className={review.kind === "ui" ? "text-accent" : "text-warning"}>
                    <span className="flex items-center gap-1.5 text-meta font-medium">
                      <Icon size={15} aria-hidden />
                      {label(review)}
                    </span>
                  </span>
                  <strong className="line-clamp-2 text-body font-semibold tabular-nums">
                    {review.kind === "ui"
                      ? review.after
                      : `${review.name}：${value(review.before, review.unit)} → ${value(review.after, review.unit)}`}
                  </strong>
                  <span className="line-clamp-2 text-meta text-muted">{review.impact}</span>
                </span>
                <ChevronRight aria-hidden size={16} className="shrink-0 text-muted" />
              </button>
            );
          })}
        </div>
      )}
      {showRecords && (
        <div className="mt-4">
          <ClusterOutcomes {...props} />
        </div>
      )}
      {current && (
        <ReviewSheet
          key={current.id}
          {...props}
          item={current}
          stale={selected?.version !== current.version}
          onDismiss={() => setSelected(undefined)}
          restoreFocus={() =>
            (trigger.current?.isConnected ? trigger.current : header.current)?.focus()
          }
        />
      )}
    </section>
  );
}
