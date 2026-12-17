import { CalendarCheck, Trash2 } from "lucide-react";
import { FRIENDLY_SCHEDULE_MODE_LABELS, MONTHDAY_OPTIONS, type ScheduleMode, WEEKDAY_OPTIONS } from "../../lib/cron";
import { cn } from "../../lib/utils";
import { CronExecutionFields } from "./CronExecutionFields";
import { Alert, Button, Field, Input, Select, Switch, Textarea } from "../../components/ui";

const WEEKDAY_SELECT = WEEKDAY_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }));
const MONTHDAY_SELECT = MONTHDAY_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }));

/**
 * 时区/计时口径说明**常驻**（按 mode 换措辞）。改造前它只在 daily/weekly/advanced 下出现，
 * 切到「某时一次」时凭空消失 —— 而那一档恰恰是唯一读设备本地时钟的，最需要解释。
 */
const MODE_HINT: Record<ScheduleMode, string> = {
  daily: "按北京时间（服务时区）执行。",
  weekdays: "每周一至周五按北京时间（服务时区）执行。",
  weekly: "按北京时间（服务时区）执行。",
  monthly: "每月指定日期按北京时间（服务时区）执行（若当月不足该日则跳过）。",
  hourly: "按固定小时步进循环执行（北京时间整点基准）。",
  advanced: "按北京时间（服务时区）执行。",
  once: "按你设备的本地时间选择，保存时自动换算成北京时间。",
  after: "从现在开始计时。",
};

/** 未填完 ≠ 填错：这两句走 faint 引导语气，不进 danger。 */
const INCOMPLETE_HINT: Partial<Record<ScheduleMode, string>> = {
  once: "选择日期时间后即可创建。",
  advanced: "填写 Cron 表达式后即可创建。",
};

const CRON_EXAMPLES = [
  { cron: "*/30 * * * *", label: "每 30 分钟" },
  { cron: "0 9 1 * *", label: "每月 1 号 9:00" },
  { cron: "0 18 * * 5", label: "每周五 18:00" },
];

/** `datetime-local` 的 `min`：设备本地此刻，`YYYY-MM-DDTHH:mm`（该控件不认时区与秒）。 */
function localDateTimeMin(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}`;
}

import { type CronFormProps, useCronForm } from "./useCronForm";

export function CronForm(props: CronFormProps) {
  const { job, onCancel, onDelete, deleteDisabled, simplified = false, formId, hideActions = false, models } = props;
  const {
    editing, scheduleModeGroupName, unrestorable, mode, setMode, advancedOpen, setAdvancedOpen, time,
    setTime, weekday, setWeekday, monthday, setMonthday, everyHours, setEveryHours, hourlyMinute,
    setHourlyMinute, minutes, setMinutes, at, setAt, cron, setCron, advOneshot, setAdvOneshot, label,
    setLabel, prompt, setPrompt, deliver, setDeliver, canSelectOrigin, resume, model, setModel, effort,
    setEffort, handleResumeChange, projectMode, setProjectMode, fixedProjectId, setFixedProjectId,
    fixedProjectOptions, hasFixableProject, busy, error, setError, incomplete, preview,
    localTimePreview, scheduleError, canSubmit, submit, deliverHint, deliverOptions,
  } = useCronForm(props);
  return (
    <form id={formId} onSubmit={submit} className="flex flex-col gap-3 px-4 py-3.5">
      {/* 飞行中锁住输入：否则用户在请求途中改了字段，不知道存进去的是哪一版。 */}
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        {simplified && (
          <div className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-muted">执行周期</span>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="执行周期">
              {FRIENDLY_SCHEDULE_MODE_LABELS.map((opt) => {
                const selected = mode === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={cn(
                      "inline-flex cursor-pointer items-center rounded-lg border px-2.5 py-1.5 text-caption font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring [@media(hover:none)]:min-h-11",
                      selected
                        ? "border-accent/40 bg-accent-soft text-accent"
                        : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                    )}
                  >
                    <input
                      type="radio"
                      name={scheduleModeGroupName}
                      value={opt.value}
                      checked={selected}
                      onChange={() => {
                        setMode(opt.value);
                        setAdvancedOpen(false);
                      }}
                      className="sr-only"
                    />
                    {opt.label}
                  </label>
                );
              })}
            </div>
          </div>
        )}
        {/* 窄屏两列网格(360px 下不横向溢出、控件等宽对齐);≥sm 回到按内容取宽的一行。 */}
        <div data-cron-schedule-fields="" className="grid grid-cols-2 items-start gap-3 sm:flex sm:flex-wrap">
          {!simplified && (
            <Field label="时间" className="min-w-0 sm:w-44">
              <Select
                value={mode}
                onValueChange={(v) => {
                  const next = v as ScheduleMode;
                  setMode(next);
                  setAdvancedOpen(next === "advanced");
                }}
                options={
                  mode === "advanced"
                    ? [
                        ...FRIENDLY_SCHEDULE_MODE_LABELS,
                        { value: "advanced", label: "高级 Cron（下方已展开）" },
                      ]
                    : FRIENDLY_SCHEDULE_MODE_LABELS
                }
                inputSize="sm"
              />
            </Field>
          )}
          {(mode === "daily" || mode === "weekdays" || mode === "weekly" || mode === "monthly") && (
            <Field label="几点" className="min-w-0 sm:w-32" error={scheduleError}>
              <Input
                type="time"
                inputSize="sm"
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </Field>
          )}
          {mode === "weekly" && (
            <Field label="星期" className="min-w-0 sm:w-32">
              <Select
                value={String(weekday)}
                onValueChange={(v) => setWeekday(Number(v))}
                options={WEEKDAY_SELECT}
                inputSize="sm"
              />
            </Field>
          )}
          {mode === "monthly" && (
            <Field label="每月几号" className="min-w-0 sm:w-32">
              <Select
                aria-label="每月几号"
                data-testid="cron-monthday-select"
                value={String(monthday)}
                onValueChange={(v) => setMonthday(Number(v))}
                options={MONTHDAY_SELECT}
                inputSize="sm"
              />
            </Field>
          )}
          {mode === "hourly" && (
            <>
              <Field label="每隔几小时" className="min-w-0 sm:w-28" error={scheduleError}>
                <Input
                  type="number"
                  aria-label="每隔几小时"
                  data-testid="cron-every-hours-input"
                  min={1}
                  max={23}
                  inputSize="sm"
                  value={everyHours}
                  onChange={(e) => setEveryHours(Number(e.target.value))}
                />
              </Field>
              <Field label="第几分" className="min-w-0 sm:w-24">
                <Input
                  type="number"
                  aria-label="第几分"
                  data-testid="cron-hourly-minute-input"
                  min={0}
                  max={59}
                  inputSize="sm"
                  value={hourlyMinute}
                  onChange={(e) => setHourlyMinute(Number(e.target.value))}
                />
              </Field>
            </>
          )}
          {mode === "after" && (
            <Field label="分钟后" className="min-w-0 sm:w-28" error={scheduleError}>
              <Input
                type="number"
                min={1}
                inputSize="sm"
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </Field>
          )}
          {mode === "once" && (
            <Field label="日期时间" className="col-span-2 min-w-0 sm:w-52" error={scheduleError}>
              <Input
                type="datetime-local"
                inputSize="sm"
                value={at}
                // 原生选择器直接把过去的时刻灰掉，而不是选完再被「该时间已过去」打回。
                min={localDateTimeMin()}
                onChange={(e) => setAt(e.target.value)}
              />
            </Field>
          )}
        </div>

        <p className="text-caption text-faint">{MODE_HINT[mode]}</p>

        {/* 高级 Cron 折叠项：覆盖 95% 常见场景的友好预设在前，自定义 5 段 Cron 收进折叠区 */}
        <details
          data-testid="cron-advanced-details"
          open={advancedOpen}
          onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
          className="rounded-xl border border-border/65 bg-bg/45 px-3 py-2"
        >
          <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-caption font-medium text-muted">
            <span>高级 Cron（自定义 5 段表达式）</span>
            {mode === "advanced" && (
              <span className="rounded bg-accent-soft px-1.5 py-0.5 text-caption font-medium text-accent">
                当前生效
              </span>
            )}
          </summary>
          <div className="mt-2.5 flex flex-col gap-2.5 border-t border-border/60 pt-2.5">
            <div className="grid grid-cols-2 items-start gap-3 sm:flex sm:flex-wrap">
              <Field
                label="Cron 表达式"
                className="min-w-0 sm:w-44"
                hint="分 时 日 月 周"
                error={mode === "advanced" ? scheduleError : undefined}
              >
                <Input
                  inputSize="sm"
                  data-testid="cron-advanced-input"
                  value={cron}
                  onChange={(e) => {
                    setCron(e.target.value);
                    if (mode !== "advanced") setMode("advanced");
                  }}
                  placeholder="0 9 * * 1"
                  className="font-mono"
                />
              </Field>
              {/* 不用 <label> 包 Switch:Radix Switch 是 <button>,label 的点击转发对它无效
                  (点文字不会切换,是假的可点区),名字由 aria-label 承载即可。 */}
              <span className="flex select-none items-center gap-2 self-end pb-2 text-body text-fg">
                <Switch
                  checked={advOneshot}
                  onCheckedChange={(checked) => {
                    setAdvOneshot(checked);
                    if (mode !== "advanced") setMode("advanced");
                  }}
                  aria-label="一次性"
                />
                一次性
              </span>
              {mode !== "advanced" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="cron-use-advanced"
                  className="self-end"
                  onClick={() => setMode("advanced")}
                >
                  使用此表达式
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="cron-back-friendly"
                  className="self-end text-muted"
                  onClick={() => {
                    setMode(job?.oneshot ? "once" : "daily");
                    setAdvancedOpen(false);
                  }}
                >
                  切回友好模式
                </Button>
              )}
            </div>

            <div className="oc-surface-recessed flex flex-wrap items-center gap-1.5 rounded-xl px-3 py-2">
              <span className="mr-0.5 text-caption font-medium text-muted">常用表达式</span>
              {CRON_EXAMPLES.map((ex) => (
                <Button
                  key={ex.cron}
                  type="button"
                  variant="secondary"
                  size="sm"
                  shape="pill"
                  className="font-normal"
                  onClick={() => {
                    setCron(ex.cron);
                    setMode("advanced");
                  }}
                >
                  {ex.label}
                </Button>
              ))}
            </div>
          </div>
        </details>

        {unrestorable && mode === "advanced" && (
          <Alert
            tone="info"
            density="compact"
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (job?.oneshot) {
                    setMode("once");
                    setAt("");
                  } else {
                    setMode("daily");
                  }
                }}
              >
                改用友好模式
              </Button>
            }
          >
            这个任务按具体日期或复杂规则创建，只能用 Cron 表达式展示。
          </Alert>
        )}

        <Field label="标题（可选）">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="周报提醒" />
        </Field>
        <Field label="内容 / 指令" required>
          <Textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="到点要专家做什么，例如：汇总本周进展并推送给我"
            className="resize-y"
          />
        </Field>
        <Field label="送达方式" hint={deliverHint}>
          <Select
            value={deliver}
            onValueChange={setDeliver}
            options={deliverOptions}
            inputSize="sm"
            className="sm:w-52"
          />
        </Field>
        <CronExecutionFields
          resume={resume}
          canSelectOrigin={canSelectOrigin}
          onResumeChange={handleResumeChange}
          model={model}
          onModelChange={setModel}
          effort={effort}
          onEffortChange={setEffort}
          models={models}
        />
        {simplified ? (
          <details className="rounded-xl border border-border/65 bg-bg/45 px-3 py-2">
            <summary className="cursor-pointer select-none text-caption font-medium text-muted">
              更多设置（归属项目）
            </summary>
            <div className="flex flex-col gap-3 pt-2.5">
              <Field
                label="项目归属"
                hint={
                  !hasFixableProject
                    ? "当前暂无可用的工作项目，请先在任务看板创建项目后才可固定归属。"
                    : projectMode === "fixed"
                      ? "固定到选定工作项目；项目被归档或删除后，任务会暂停并记录原因。"
                      : "随会话移动：由触发时的当前项目决定。"
                }
              >
                <Select
                  aria-label="项目归属"
                  data-testid="cron-project-mode-select"
                  value={projectMode}
                  onValueChange={(v) => setProjectMode(v as "follow_session" | "fixed")}
                  options={[
                    { value: "follow_session", label: "随会话移动" },
                    {
                      value: "fixed",
                      label: hasFixableProject ? "固定工作项目" : "固定工作项目（暂无可用项目）",
                      disabled: !hasFixableProject,
                    },
                  ]}
                  inputSize="sm"
                  className="sm:w-56"
                />
              </Field>
              {projectMode === "fixed" && (
                <Field
                  label="归属工作项目"
                  hint={
                    fixedProjectOptions.length === 0
                      ? "暂无未归档的工作项目，请先创建项目或改用「随会话移动」。"
                      : undefined
                  }
                >
                  <Select
                    aria-label="归属工作项目"
                    data-testid="cron-fixed-project-select"
                    value={fixedProjectId}
                    onValueChange={setFixedProjectId}
                    disabled={fixedProjectOptions.length === 0}
                    options={
                      fixedProjectOptions.length > 0
                        ? fixedProjectOptions
                        : [{ value: "", label: "暂无可用项目" }]
                    }
                    inputSize="sm"
                    className="sm:w-56"
                  />
                </Field>
              )}
            </div>
          </details>
        ) : (
          <div className="flex flex-col gap-3">
            <Field
              label="项目"
              hint={
                !hasFixableProject
                  ? "当前暂无可用的工作项目，请先创建工作项目后才可固定归属。"
                  : projectMode === "fixed"
                    ? "固定到选定工作项目；项目被归档或删除后，任务会失败并记录原因，不会悄悄改到别的项目上。"
                    : "随会话移动：由触发它的那个会话当时所属的项目决定。"
              }
            >
              <Select
                aria-label="项目归属"
                data-testid="cron-project-mode-select"
                value={projectMode}
                onValueChange={(v) => setProjectMode(v as "follow_session" | "fixed")}
                options={[
                  { value: "follow_session", label: "随会话移动" },
                  {
                    value: "fixed",
                    label: hasFixableProject ? "固定工作项目" : "固定工作项目（暂无可用项目）",
                    disabled: !hasFixableProject,
                  },
                ]}
                inputSize="sm"
                className="sm:w-56"
              />
            </Field>
            {projectMode === "fixed" && (
              <Field
                label="归属工作项目"
                hint={
                  fixedProjectOptions.length === 0
                    ? "暂无未归档的工作项目，请先创建项目或改用「随会话移动」。"
                    : undefined
                }
              >
                <Select
                  aria-label="归属工作项目"
                  data-testid="cron-fixed-project-select"
                  value={fixedProjectId}
                  onValueChange={setFixedProjectId}
                  disabled={fixedProjectOptions.length === 0}
                  options={
                    fixedProjectOptions.length > 0
                      ? fixedProjectOptions
                      : [{ value: "", label: "暂无可用项目" }]
                  }
                  inputSize="sm"
                  className="sm:w-56"
                />
              </Field>
            )}
          </div>
        )}
      </fieldset>

      {/* <output>(隐含 role=status)+ aria-live:改排程时读屏用户能听到预览变化。
          用 <output> 而非 p[role=status] 是跟随仓内既有写法(ListSkeleton / AuthGate)。 */}
      <output
        aria-live="polite"
        className={cn(
          "flex items-start gap-2 rounded-xl px-3 py-2 text-caption tabular-nums",
          !incomplete && preview.ok && preview.unparsed
            ? "oc-callout oc-callout-warning"
            : "oc-surface-recessed",
        )}
      >
        {incomplete ? (
          <span className="text-faint">{INCOMPLETE_HINT[mode]}</span>
        ) : preview.ok ? (
          <>
            <CalendarCheck
              size={13}
              strokeWidth={1.85}
              aria-hidden="true"
              className={cn("mt-0.5 shrink-0", preview.unparsed ? "text-warning" : "text-accent")}
            />
            <span className={preview.unparsed ? "text-warning" : "text-muted"}>
              {preview.unparsed ? (
                <>
                  无法解析成自然语言，请确认这是你要的表达式：
                  <span className="font-mono font-medium text-fg">{preview.human}</span>
                </>
              ) : (
                <>
                  {editing ? "将改为：" : "将创建："}
                  <span className="font-medium text-fg">{preview.human}</span>
                  {localTimePreview && (
                    <span
                      data-testid="cron-local-time-preview"
                      className="ml-1.5 text-muted"
                    >
                      · {localTimePreview.label}
                    </span>
                  )}{" "}
                  · {preview.oneshot ? "只跑一次" : "重复执行"}
                </>
              )}
            </span>
          </>
        ) : null}
      </output>

      {error && (
        <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
          {error}
        </Alert>
      )}

      {/* 操作条：内联模式窄屏吸底；外部 Modal 传 hideActions 时由 Modal.footer 承载固定底栏。 */}
      {!hideActions && (
        <div
          data-cron-form-actions=""
          className="flex items-center gap-2 max-md:sticky max-md:bottom-0 max-md:z-[1] max-md:-mx-4 max-md:-mb-3.5 max-md:border-t max-md:border-border max-md:bg-surface/95 max-md:px-4 max-md:py-2 max-md:backdrop-blur-md"
        >
          {editing && onDelete && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onDelete}
              disabled={busy || deleteDisabled}
              className="oc-btn-tactile -ml-2 gap-1.5 rounded-lg px-2.5 font-normal text-danger hover:bg-danger-soft"
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              删除任务
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy} className="ml-auto">
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
            {editing ? "保存修改" : "创建任务"}
          </Button>
        </div>
      )}
    </form>
  );
}
