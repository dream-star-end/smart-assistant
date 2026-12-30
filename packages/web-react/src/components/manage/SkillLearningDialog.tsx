import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../lib/api/http";
import {
  requestSkillLearning,
  type SkillLearningChange,
  type SkillLearningItem,
  type SkillLearningSettings,
} from "../../lib/api/skillLearning";
import type { AuthSession } from "../../lib/types";
import { Alert, Badge, Button, ListSkeleton, Modal, Switch, useConfirm } from "../ui";

const kinds = { suggestion: "流程建议", review: "问题复核", hint: "查阅提示" };
const states = { observed: "仅记录", candidate: "候选", active: "生效中", paused: "已暂停" };

function LearningRecord({
  item,
  busy,
  enabled,
  update,
}: {
  item: SkillLearningItem;
  busy: boolean;
  enabled: boolean;
  update: (change: SkillLearningChange) => void;
}) {
  const { id, name, status } = item;
  return (
    <li className="min-w-0 space-y-1 px-4 py-3">
      <div className="flex items-start justify-between gap-2">
        <strong className="min-w-0 break-words text-body font-medium text-fg [overflow-wrap:anywhere]">{name}</strong>
        <Badge size="sm" tone={status === "active" ? "success" : "neutral"}>{states[status]}</Badge>
      </div>
      <p className="text-meta leading-relaxed text-muted [overflow-wrap:anywhere]">
        {kinds[item.kind]} · {item.reason}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <p className="flex flex-wrap gap-x-3 text-caption tabular-nums text-muted">
          <span>查读会话 {item.views}</span>
          <span>异常会话 {item.issues}</span>
          <span>已核实找回 {item.verified}</span>
          <span>结果未确认 {item.unknown}</span>
        </p>
        {status !== "observed" && (
          <div className="flex items-center gap-1">
            {status === "active" && (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => update({ action: "pause", id })}>
                暂停
              </Button>
            )}
            {status === "paused" && !item.locked && (
              <Button variant="secondary" size="sm" disabled={busy || !enabled} onClick={() => update({ action: "resume", id })}>
                恢复
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => update({ action: "revert", id })}>
              撤销
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

function failureMessage(error: unknown, writing: boolean) {
  if (error instanceof ApiError && (error.status === 409 || error.status === 412)) {
    return "记录已有更新，请刷新后再操作。";
  }
  return writing ? "暂时无法确认更改结果，请刷新查看。" : "暂时无法加载技能学习设置。";
}

function useSkillLearning(auth: AuthSession, epoch: number) {
  const [settings, setSettings] = useState<SkillLearningSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [confirm, confirmation] = useConfirm();
  const pending = useRef<AbortController | null>(null);
  const request = useCallback(async (change?: SkillLearningChange & { revision: number }) => {
    if (pending.current || auth.snapshot().epoch !== epoch) return;
    const operation = new AbortController();
    pending.current = operation;
    const current = () => pending.current === operation && auth.snapshot().epoch === epoch;
    setBusy(true);
    setError(null);
    try {
      if (change?.action === "clear" || change?.action === "revert") {
        const clear = change.action === "clear";
        const accepted = await confirm({
          title: clear ? "清空技能学习记录？" : "撤销这项改进？",
          body: clear
            ? "移除学习记录和改进建议，不改变学习开关，也不会删除技能。"
            : "这项建议将不再生效，技能原文不受影响。",
          confirmText: clear ? "确认清空" : "确认撤销",
          danger: true,
        });
        if (!accepted || !current()) return;
      }
      const response = await requestSkillLearning(auth, operation.signal, change);
      if (current()) setSettings(response);
    } catch (err) {
      if (!current()) return;
      setSettings(null);
      if (!change && err instanceof ApiError && err.status === 404) setUnsupported(true);
      else setError(failureMessage(err, Boolean(change)));
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(false);
      }
    }
  }, [auth, epoch, confirm]);

  useEffect(() => {
    void request();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [request]);

  const update = (change: SkillLearningChange) => {
    if (settings) void request({ ...change, revision: settings.revision });
  };
  return { settings, busy, error, unsupported, confirmation, update, reload: () => void request() };
}

export default function SkillLearningDialog({
  auth,
  epoch,
  onClose,
}: {
  auth: AuthSession;
  epoch: number;
  onClose: () => void;
}) {
  const { settings, busy, error, unsupported, confirmation, update, reload } = useSkillLearning(auth, epoch);
  const label = settings?.unified ? "技能学习" : "允许本地学习";
  return (
    <Modal open mobile="sheet" size="md" title="技能学习" onOpenChange={(open) => { if (!open) onClose(); }}>
      {confirmation}
      {unsupported ? (
        <p className="text-body text-muted">当前版本暂不支持技能学习，已有技能仍可正常使用。</p>
      ) : error ? (
        <Alert
          tone="warning"
          density="compact"
          action={<Button size="sm" onClick={reload}>刷新</Button>}
        >
          {error}
        </Alert>
      ) : !settings ? (
        <ListSkeleton rows={2} />
      ) : (
        <div className="space-y-4" aria-busy={busy}>
          <section className="oc-surface-card space-y-2 rounded-xl p-4">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-body font-medium text-fg">{label}</h3>
              <Switch
                aria-label={label}
                checked={settings.enabled}
                disabled={busy}
                onCheckedChange={(next) => update({ action: next ? "enable" : "disable" })}
              />
            </div>
            <p className="text-meta leading-relaxed text-muted">
              {settings.unified
                ? "默认开启。在非项目私聊中，主助手会将验证过、可复用的方法脱敏后自动保存为个人技能，遇到改进时更新，不覆盖手写内容。"
                : "仅在主助手的非项目私聊中记录个人技能的使用情况。搜索未命中时，最多补充一条查阅提示。"}
            </p>
            <p className="text-caption leading-relaxed text-muted">
              {settings.unified
                ? "关闭后停止记录和自动维护，暂停查阅提示，已保存的技能仍可使用。重新开启后恢复自动维护，不恢复已暂停的提示。"
                : "关闭后停止记录、暂停提示并关闭自动维护。重新开启学习不会自动恢复提示或自动维护。"}
            </p>
            {!settings.unified && settings.enabled && settings.autoMaintain !== undefined && (
              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-body font-medium text-fg">自动创建和维护个人技能</h3>
                  <Switch
                    aria-label="自动创建和维护个人技能"
                    checked={settings.autoMaintain}
                    disabled={busy}
                    onCheckedChange={(next) => update({ action: next ? "enable-auto" : "disable-auto" })}
                  />
                </div>
                <p className="text-meta leading-relaxed text-muted">
                  开启后，助手会把验证过、可复用的方法脱敏后保存为个人技能，并自动更新。不会覆盖你手写的内容、删除技能或替你授权执行。
                </p>
                <p className="text-caption leading-relaxed text-muted">
                  关闭自动维护后，已保存的技能仍可使用和手动管理。
                </p>
              </div>
            )}
          </section>
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-body font-medium text-fg">学习记录</h3>
              {settings.items.length > 0 && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => update({ action: "clear" })}>
                  清空记录
                </Button>
              )}
            </div>
            {settings.items.length > 0 ? (
              <>
                <p className="text-caption leading-relaxed text-muted">
                  查读按会话去重。找回指重新检索到技能，不代表任务成功；会话异常也不一定由技能引起。候选建议尚未生效。
                </p>
                <ul className="oc-surface-card divide-y divide-border rounded-xl">
                  {settings.items.map((item) => (
                    <LearningRecord key={item.id} item={item} busy={busy} enabled={settings.enabled} update={update} />
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-meta text-muted">暂无学习记录。</p>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}
