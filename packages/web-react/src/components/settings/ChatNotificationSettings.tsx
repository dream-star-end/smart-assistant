import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { AppBinding, ChatNotificationPrefs, ChatPlatform } from "../../lib/api/chatApps";
import { Button, Switch } from "../ui";
import { apps, status } from "./chatAppPresentation";

type Props = {
  rows: AppBinding[];
  preferences: ChatNotificationPrefs;
  busy: boolean;
  conflict: boolean;
  draft?: ChatNotificationPrefs;
  onEdit: (value?: ChatNotificationPrefs) => void;
  onSave: (target: ChatPlatform, preferences: ChatNotificationPrefs) => void;
};

const field = "min-h-11 min-w-0 w-full rounded-xl border border-border bg-surface px-2 text-body text-fg focus-visible:ring-2 focus-visible:ring-ring";
function localZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
export function sameRouting(a: ChatNotificationPrefs, b: ChatNotificationPrefs) {
  return a.primary === b.primary && a.backup === b.backup &&
    a.quiet?.start === b.quiet?.start && a.quiet?.end === b.quiet?.end && a.quiet?.zone === b.quiet?.zone;
}
function summarize({ primary, backup, quiet }: ChatNotificationPrefs) {
  const routes = primary ? `首选${apps[primary].name}${backup ? `，备用${apps[backup].name}` : ""}` : "按各渠道原有设置";
  return quiet ? `${routes} · ${quiet.start}–${quiet.end} 免打扰` : routes;
}

export function ChatNotificationSettings({ rows, preferences, busy, conflict, draft, onEdit, onSave }: Props) {
  const [open, setOpen] = useState(false);
  const paired = rows.filter((r) => r.verified);
  const active = draft ?? preferences;
  const { primary, backup, quiet } = active;
  const bound = (p?: ChatPlatform) => paired.find((r) => r.platform === p);
  const missing = (!!primary && !bound(primary)) || (!!backup && !bound(backup));
  const unavailable = (p?: ChatPlatform) => !!p && bound(p)?.state !== "online";
  const dirty = !sameRouting(active, preferences);
  const invalid = conflict || missing || (quiet && (!quiet.start || !quiet.end || quiet.start === quiet.end));
  const zone = localZone();
  const update = (next: ChatNotificationPrefs) => onEdit(sameRouting(next, preferences) ? undefined : next);
  if (!paired.length) return null;

  function select(which: "primary" | "backup", title: string) {
    const value = active[which];
    return (
      <label className="block min-w-0 space-y-1">
        <span className="text-meta text-muted">{title}</span>
        <select
          className={field}
          aria-label={title}
          disabled={busy || (which === "backup" && !primary)}
          value={value ?? ""}
          onChange={(event) => {
            const next = (event.target.value || undefined) as ChatPlatform | undefined;
            if (which === "primary") update({ ...active, primary: next, backup: next && next !== backup ? backup : undefined });
            else update({ ...active, backup: next });
          }}
        >
          <option value="">{which === "primary" ? "按原有设置" : "不使用备用"}</option>
          {value && !bound(value) && <option value={value} disabled>{apps[value].name}（已断开）</option>}
          {paired.filter((r) => which !== "backup" || r.platform !== primary).map((r) => (
            <option key={r.platform} value={r.platform}>
              {apps[r.platform].name}{r.state === "online" ? "" : `（${status(r)}）`}
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <section className="oc-surface-card overflow-hidden rounded-2xl border border-border">
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-2xl px-3 py-3 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 space-y-1">
          <span className="block font-medium">通知偏好{dirty && <span className="ml-2 text-caption text-warning">未保存</span>}</span>
          <span className="block text-meta text-muted">{summarize(preferences)}</span>
        </span>
        <ChevronDown aria-hidden size={16} className={open ? "shrink-0 rotate-180" : "shrink-0"} />
      </button>
      {open && (
        <div className="space-y-3 border-t border-border px-3 py-3 sm:px-4">
          <p className="text-caption leading-relaxed text-muted">
            助理主动通知和网页任务完成提醒优先发到首选渠道，不能送达时再尝试备用。网页任务仍需在对应渠道开启完成提醒。
            渠道内长任务的状态提醒只发回原渠道，也遵循免打扰。
          </p>
          {conflict && (
            <p role="alert" className="text-caption text-warning">
              通知偏好已在别处更新。请先取消修改，查看最新设置后再编辑。
            </p>
          )}
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            {select("primary", "首选渠道")}
            {select("backup", "备用渠道")}
          </div>
          {missing ? (
            <p role="alert" className="text-caption text-warning">已选渠道已断开，请重新选择。</p>
          ) : (unavailable(primary) || unavailable(backup)) && (
            <p className="text-caption text-warning">所选渠道当前未全部连接，通知可能无法送达。</p>
          )}
          {primary && !bound(primary)?.notify && (
            <p className="text-caption text-muted">首选渠道未开启网页任务完成提醒。可在该渠道的管理页开启。</p>
          )}
          <div className="flex min-h-11 items-center justify-between gap-3">
            <div>
              <div>免打扰</div>
              <p className="mt-1 text-caption text-muted">不影响对话回复和单独指定时间的定时提醒。</p>
            </div>
            <Switch
              aria-label="免打扰"
              checked={!!quiet}
              disabled={busy}
              onCheckedChange={(on) => update({ ...active, quiet: on ? preferences.quiet ?? { start: "22:00", end: "08:00", zone } : undefined })}
            />
          </div>
          {quiet && (
            <>
              <div className="grid min-w-0 grid-cols-2 gap-2">
                {(["start", "end"] as const).map((key) => (
                  <label key={key} className="min-w-0 space-y-1 text-meta text-muted">
                    <span>{key === "start" ? "开始时间" : "结束时间"}</span>
                    <input
                      type="time"
                      className={field}
                      disabled={busy}
                      value={quiet[key]}
                      onChange={(event) => update({ ...active, quiet: { ...quiet, [key]: event.target.value } })}
                    />
                  </label>
                ))}
              </div>
              <p className="break-words text-caption text-muted">
                每天按 {quiet.zone} 执行{quiet.start > quiet.end ? "，次日结束" : ""}。
                {quiet.zone !== zone && (
                  <Button size="sm" variant="link" disabled={busy} onClick={() => update({ ...active, quiet: { ...quiet, zone } })}>
                    改用本机时区
                  </Button>
                )}
              </p>
              {!conflict && !missing && invalid && <p role="alert" className="text-caption text-warning">请填写不同的开始与结束时间。</p>}
            </>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy || !dirty} onClick={() => onEdit()}>取消修改</Button>
            <Button variant="primary" size="sm" disabled={busy || !dirty || !!invalid} onClick={() => onSave(paired[0]!.platform, active)}>保存通知偏好</Button>
          </div>
        </div>
      )}
    </section>
  );
}
