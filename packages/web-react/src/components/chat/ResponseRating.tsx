/**
 * 每条 assistant 回复底部的**极轻**评价反馈行（boss 选定形态）。
 *
 * 三态（默认只两个 thumb 图标按钮，嵌在 AssistantCard 的单行动作条里，不带任何可见文案 ——
 * OCV5-359 去掉了「这条回复怎么样?」引导语，可访问名留在 aria-label 上）：
 *  1. 未评：👍 👎。
 *  2. 已评：选中 thumb 高亮(aria-pressed)，读屏播报「谢谢反馈」；再点任一 thumb 可改评/补充（不做取消）。
 *  3. 展开（点 👎 后就地展开，非弹窗）：问题标签 Chip 多选 + 一句话可选输入 + 提交。
 *
 * 布局：根节点 `display:contents`，两个 thumb 直接成为动作条的 flex 子项（与复制 / 更多并排），
 * 展开的补充区 `basis-full order-last` 自动换到动作条下方另起一行。
 *
 * 数据流（单一权威 = App 持有的 ratings Map，经 Context 下发）：
 *  - 点 thumb → 立即静默 `submit`（乐观：App 同步更新 Map，随后 POST；thumb 本身即最有价值信号）。
 *  - 填标签/评论点「提交」→ 同一个 `submit`（后端 upsert 覆盖 rating/tags/comment）。
 *  - App 的 ratings Map 变更 → 本卡作为 Context 消费者**穿透** MessageRenderer 的 sig-memo 重渲
 *    （React 保证 context 消费者在被 memo 祖先包裹时仍随 context 变更重渲），故无需改渲染签名。
 *
 * 门控：Context 为 null（demo / 未登录）时整卡渲染 null —— 未登录用户天然隐藏
 * （后端 response-rating 端点强制 JWT，未登录会 401）。是否为「有正文、非 error 的
 * assistant 回复」由挂载点 AssistantCard 判定，本组件不重复。点赞一步完成；点踩立即记录并
 * 展开可选原因，用户无需为了提交差评再完成第二步。
 */
import { ThumbsDown, ThumbsUp, X } from "lucide-react";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";
import { reportClientFriction } from "../../lib/clientFriction";
import { cn } from "../../lib/utils";
import { Button, IconButton } from "../ui";

export type ResponseRatingValue = "up" | "down";
/** 一条消息的已评快照（回读 GET 只回 rating+tags，不含 comment，仅用于标「已评」高亮）。*/
export type RatingEntry = { rating: ResponseRatingValue; tags: string[] };
/** 提交入参（sessionId/model 由 App 侧 submit 兜底补全，本组件不感知）。*/
export type RatingSubmitInput = {
  messageId: string;
  rating: ResponseRatingValue;
  traceId?: string | null;
  tags?: string[];
  comment?: string;
};
/** Context 载荷：已评 Map（权威源，含乐观态）+ 静默提交入口。null=禁用（demo/未登录）。*/
export type ResponseRatingCtx = {
  ratings: Map<string, RatingEntry>;
  submit: (input: RatingSubmitInput) => void;
  /** 方案 a：需一次性脉冲高亮引导的评分行 messageId（高成本 turn 完成后 App 下发，4s 自熄）。
   *  可选字段，向后兼容既有消费方；仅命中且未评的卡加脉冲类，绝不表示"已选态"。*/
  nudgeId?: string | null;
  /** 仅用于无文本体验遥测关联，不参与评分业务提交。 */
  sessionId?: string | null;
  /** 现场读取内存 access token，避免 refresh 后闭包持有旧 token。 */
  getToken?: () => string | null | undefined;
};

const Ctx = createContext<ResponseRatingCtx | null>(null);

export function ResponseRatingProvider({
  value,
  children,
}: {
  value: ResponseRatingCtx | null;
  children: ReactNode;
}) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useResponseRating(): ResponseRatingCtx | null {
  return useContext(Ctx);
}

// 标签集（≤8/个≤32 由后端兜底，这里都是短词，天然合规）。
const DOWN_TAGS = [
  "不准确",
  "没完成",
  "没按要求",
  "工具失败",
  "太慢",
  "太啰嗦",
  "格式问题",
  "其他",
] as const;

/** 单个可切换标签 Chip —— 复用仓内既有 chip 视觉（PublishPanel 同款），增加触感层次。*/
function TagChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        // 触屏下 chip 加高到 44px 触控靶(桌面保持紧凑)。
        "oc-btn-tactile rounded-full border px-2.5 py-1 text-caption font-medium outline-none transition-all duration-150 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
        active
          ? "border-accent/50 bg-accent-soft text-accent shadow-soft"
          : "border-border bg-surface text-muted hover:border-accent/40 hover:bg-hover hover:text-fg",
      )}
    >
      {label}
    </button>
  );
}

/** 单个 thumb 图标按钮，选中态高亮（tone=accent + 暖陶土微底 + 实心图标），尺寸对齐 MessageActions。*/
function ThumbButton({
  kind,
  selected,
  onClick,
}: {
  kind: ResponseRatingValue;
  selected: boolean;
  onClick: () => void;
}) {
  const Icon = kind === "up" ? ThumbsUp : ThumbsDown;
  // aria-label 用「点赞/点踩」而非「有帮助/…」——避免与正向标签「有帮助」的可访问名撞车。
  const label = kind === "up" ? "点赞" : "点踩";
  return (
    <IconButton
      size="sm"
      shape="square"
      variant="muted"
      aria-label={label}
      aria-pressed={selected}
      title={label}
      className={cn(
        "oc-btn-tactile",
        selected && "bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent",
      )}
      onClick={onClick}
    >
      <Icon size={15} strokeWidth={1.75} className={cn(selected && "fill-current")} />
    </IconButton>
  );
}

function RatingDetailPanel({
  tags,
  comment,
  onToggleTag,
  onChangeComment,
  onSubmit,
  onClose,
}: {
  tags: string[];
  comment: string;
  onToggleTag: (t: string) => void;
  onChangeComment: (v: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  return (
    <div
      data-rating-panel
      className="oc-surface-card order-last mt-1.5 flex basis-full flex-col gap-2.5 rounded-xl px-3.5 py-3 animate-in"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-caption font-medium text-muted">已记录，可选补充原因</p>
        <IconButton
          size="sm"
          shape="square"
          variant="muted"
          aria-label="关闭补充原因"
          title="暂不补充"
          className="oc-btn-tactile -mr-1 -my-1"
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.75} />
        </IconButton>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {DOWN_TAGS.map((t) => (
          <TagChip key={t} label={t} active={tags.includes(t)} onClick={() => onToggleTag(t)} />
        ))}
      </div>
      <div className="flex items-center gap-2">
        <input
          value={comment}
          onChange={(e) => onChangeComment(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              onSubmit();
            }
          }}
          maxLength={500}
          // placeholder 不构成可访问名,读屏需要显式名字。
          aria-label="补充评价"
          placeholder="补充说说哪里不好（可选）"
          // text-base（≥16px）防 iOS 聚焦整页放大，md+ 回落紧凑字号（与 Input 原语同策略）。
          className="oc-field-control h-8 min-w-0 flex-1 rounded-lg border border-border-control/30 px-2.5 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-body"
        />
        <Button size="sm" variant="secondary" shape="pill" className="oc-btn-tactile oc-btn-secondary-craft" onClick={onSubmit}>
          保存补充
        </Button>
      </div>
    </div>
  );
}

/**
 * 挂在 AssistantCard 正文/MetaRow 之后的评价行。messageId 稳定（= server messageId 或本地
 * mint id），traceId = per-turn canonical 请求ID（best-effort，后端可选）。
 */
export function ResponseRatingCard({
  messageId,
  traceId,
}: {
  messageId: string;
  traceId: string | null;
}) {
  const ctx = useResponseRating();
  const [expanded, setExpanded] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const telemetryIdRef = useRef<string | null>(null);

  // 禁用（demo / 未登录）→ 整卡不渲染。放在所有 hook 之后以满足 hooks 规则。
  if (!ctx) return null;

  const committed = ctx.ratings.get(messageId);
  const rating = committed?.rating; // undefined=未评
  // 脉冲高亮门控:仅当本卡是被引导的那条(nudgeId 命中)且**尚未评过**时点亮 —— 已评用户不再打扰。
  const nudged = ctx.nudgeId === messageId && !rating;

  // 点 thumb：立即静默提交（只带 rating），乐观置已评。点赞保持极轻单行；点踩才展开
  // 可选原因，避免满意用户还要完成第二步。
  const clickThumb = (r: ResponseRatingValue) => {
    setTags(committed?.rating === r ? (committed.tags ?? []) : []);
    setComment("");
    setExpanded(r === "down");
    telemetryIdRef.current = reportClientFriction(
      {
        surface: "feedback",
        stage: "rating_clicked",
        code: r === "up" ? "RATING_UP" : "RATING_DOWN",
        outcome: "succeeded",
        traceId: traceId ?? undefined,
        sessionId: ctx.sessionId ?? undefined,
      },
      ctx.getToken?.(),
    );
    ctx.submit({ messageId, rating: r, traceId });
  };

  const toggleTag = (t: string) =>
    setTags((prev) =>
      prev.includes(t) ? prev.filter((x) => x !== t) : prev.length >= 8 ? prev : [...prev, t],
    );

  // 「提交」：带上标签+评论再次提交（同一 POST 覆盖）；提交后收起、保留已评态。
  const submitDetail = () => {
    if (!rating) return;
    ctx.submit({ messageId, rating, traceId, tags, comment: comment.trim() || undefined });
    reportClientFriction(
      {
        eventId: telemetryIdRef.current ?? undefined,
        surface: "feedback",
        stage: "rating_detail_saved",
        code: "RATING_DETAIL_SAVED",
        outcome: "succeeded",
        traceId: traceId ?? undefined,
        sessionId: ctx.sessionId ?? undefined,
      },
      ctx.getToken?.(),
    );
    setExpanded(false);
  };

  return (
    // display:contents —— thumb 与补充区直接参与外层动作条的 flex 排布(见文件头注释)。
    <div className="contents" data-testid="response-rating">
      {/* oc-rating-nudge:纯 box-shadow/border-radius 脉冲(见 styles.css),无布局位移、
          respect prefers-reduced-motion、暗色自适应；未命中/已评时不加,布局与常态完全一致。 */}
      <div className={cn("flex items-center gap-0.5 rounded-md", nudged && "oc-rating-nudge")}>
        <ThumbButton kind="up" selected={rating === "up"} onClick={() => clickThumb("up")} />
        <ThumbButton kind="down" selected={rating === "down"} onClick={() => clickThumb("down")} />
      </div>
      {/* 已评状态只给读屏一句确认;视觉上选中 thumb 的高亮已经够了,不再常驻一行小字。 */}
      <span className="sr-only" aria-live="polite">
        {rating && !expanded ? "谢谢反馈" : ""}
      </span>

      {expanded && rating && (
        <RatingDetailPanel
          tags={tags}
          comment={comment}
          onToggleTag={toggleTag}
          onChangeComment={setComment}
          onSubmit={submitDetail}
          onClose={() => setExpanded(false)}
        />
      )}
    </div>
  );
}
