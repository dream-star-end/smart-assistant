import {
  DEFAULT_PROMPT_PRIVACY_SUPPORT,
  type PromptPrivacySupport,
  hasPromptPrivacyControlCharacters,
} from "@openclaude/protocol/browser";
import { Shield } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import type { AutoDreamFeatureView, PrefsView } from "../../lib/modelPreferences";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, Input, Modal, Switch } from "../ui";

type Profile = NonNullable<PrefsView["system_assistant_profile"]>;

export function AssistantPrivacyPreferences({
  auth,
  sessionId,
  profile,
  autoDreamEnabled,
  autoDreamFeature,
  onPatch,
  privacySupport = { ...DEFAULT_PROMPT_PRIVACY_SUPPORT },
}: {
  privacySupport?: PromptPrivacySupport;
  auth: AuthSession;
  sessionId?: string;
  profile?: Profile;
  autoDreamEnabled?: boolean;
  autoDreamFeature?: AutoDreamFeatureView | null;
  onPatch: (patch: Record<string, unknown>) => Promise<void>;
}) {
  const nicknameInputId = useId();
  const nicknameInputRef = useRef<HTMLInputElement>(null);
  const ready = privacySupport.state === "ready";
  const enabled = Boolean(sessionId && profile?.enabled && profile.sessionId === sessionId);
  const currentNickname = enabled ? (profile?.nickname ?? "") : "";
  const [nickname, setNickname] = useState(currentNickname);
  const [pending, setPending] = useState<{
    value: Profile | null;
    scope: string | undefined;
    epoch: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [validationError, setValidationError] = useState("");
  const [autoDreamSaving, setAutoDreamSaving] = useState(false);
  const [autoDreamError, setAutoDreamError] = useState("");
  const scope = useRef(sessionId);
  scope.current = sessionId;

  useEffect(() => {
    setNickname(currentNickname);
    setValidationError("");
  }, [currentNickname]);

  const trimmed = nickname.trim();
  const hasControlChars = hasPromptPrivacyControlCharacters(nickname);
  const valid = trimmed.length > 0 && trimmed.length <= 80 && !hasControlChars;

  const autoDreamChecked = autoDreamFeature
    ? autoDreamFeature.legacy_enabled === true
    : autoDreamEnabled === true;
  const autoDreamUnavailable = Boolean(
    autoDreamFeature && !autoDreamChecked && !(autoDreamFeature.eligible && autoDreamFeature.available),
  );
  const autoDreamDisabled = autoDreamSaving || autoDreamUnavailable;
  const autoDreamHint =
    autoDreamChecked && autoDreamFeature && !autoDreamFeature.effective
      ? "当前暂不可用，后台自动学习已安全暂停。"
      : !autoDreamChecked && autoDreamFeature && !autoDreamFeature.eligible
        ? "当前套餐暂未包含此功能，升级后即可开启。"
        : !autoDreamChecked && autoDreamFeature && !autoDreamFeature.available
          ? "服务端暂未开放自动学习记忆，请稍后再试。"
          : null;

  function nicknameIssue(raw: string): string {
    if (hasPromptPrivacyControlCharacters(raw)) return "称呼不能包含不可见的控制字符。";
    if (raw.trim().length === 0) return "请先填写你希望助手在当前对话使用的称呼。";
    if (raw.trim().length > 80) return "称呼最多 80 个字符。";
    return "";
  }

  function request(value: Profile | null) {
    if (value && !ready) return;
    setError("");
    setValidationError("");
    setPending({ value, scope: sessionId, epoch: auth.snapshot().epoch });
  }

  function handleSwitchChange(checked: boolean) {
    if (!checked) {
      request(null);
      return;
    }
    if (!ready) return;
    if (!sessionId) {
      setValidationError("请先打开一个对话后再设置称呼。");
      return;
    }
    const issue = nicknameIssue(nickname);
    if (issue) {
      setValidationError(issue);
      nicknameInputRef.current?.focus();
      return;
    }
    request({ enabled: true, nickname: nickname.trim(), sessionId });
  }

  async function handleAutoDreamChange(checked: boolean) {
    if (autoDreamSaving) return;
    const requestEpoch = auth.snapshot().epoch;
    setAutoDreamSaving(true);
    setAutoDreamError("");
    try {
      await onPatch({ auto_dream_enabled: checked });
    } catch (e) {
      if (auth.snapshot().epoch === requestEpoch) {
        setAutoDreamError(apiErrorMessage(e, checked ? "开启失败，请重试" : "关闭失败，请重试"));
      }
    } finally {
      if (auth.snapshot().epoch === requestEpoch) {
        setAutoDreamSaving(false);
      }
    }
  }

  async function save() {
    const proposal = pending;
    if (proposal?.value && !ready) {
      setPending(null);
      setError("运行环境状态已变化，请更新后重新授权。");
      return;
    }
    if (!proposal || busy || proposal.scope !== scope.current || proposal.epoch !== auth.snapshot().epoch) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onPatch({ system_assistant_profile: proposal.value });
      if (scope.current === proposal.scope && proposal.epoch === auth.snapshot().epoch) {
        setPending(null);
      }
    } catch (e) {
      if (scope.current === proposal.scope && proposal.epoch === auth.snapshot().epoch) {
        setError(apiErrorMessage(e, "保存失败，请重试"));
      }
    } finally {
      if (scope.current === proposal.scope && proposal.epoch === auth.snapshot().epoch) {
        setBusy(false);
      }
    }
  }

  const next = sessionId && valid ? { enabled: true, nickname: trimmed, sessionId } : null;

  return (
    <div className="px-5 py-2">
      <section className="oc-surface-card rounded-2xl p-4">
        <div className="mb-2.5 flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent h-7 w-7 rounded-sm" aria-hidden>
            <Shield size={14} strokeWidth={1.75} />
          </span>
          <h3 className="text-section font-semibold text-fg">隐私与助手</h3>
        </div>
        <p className="mb-3.5 text-meta leading-relaxed text-muted">
          管理助手的自动记忆学习偏好，以及在当前对话里怎么称呼你。
        </p>

        {/* 全局记忆自动学习开关（与记忆工作区同一 auto_dream_enabled 偏好数据源） */}
        <div
          className="flex items-start justify-between gap-4 border-b border-border pb-3.5"
          data-testid="auto-dream-pref-row"
        >
          <div className="min-w-0">
            <div className="text-body font-medium text-fg">自动从对话中学习记忆（Auto-Dream）</div>
            <p className="mt-0.5 text-meta leading-relaxed text-muted">
              定期从近期对话中提炼你的常用偏好与背景信息，只新增不改删已有记忆，随时可在记忆工作区查看或撤回。
            </p>
            {autoDreamHint && (
              <p className="mt-1 text-caption text-warning" role="status">
                {autoDreamHint}
              </p>
            )}
          </div>
          <Switch
            aria-label="自动从对话中学习记忆（Auto-Dream）"
            checked={autoDreamChecked}
            disabled={autoDreamDisabled}
            onCheckedChange={(checked) => {
              void handleAutoDreamChange(checked);
            }}
          />
        </div>
        {autoDreamError && (
          <Alert tone="danger" className="mt-3">
            {autoDreamError}
          </Alert>
        )}

        <div className="pt-3.5">
          {!ready && (
            <output className="oc-callout oc-callout-warning mb-3.5 block rounded-lg px-3 py-2.5 text-meta leading-relaxed text-muted">
              {privacySupport.state === "upgrade_required"
                ? "当前服务版本较旧，更新后即可开启称呼设置。"
                : "暂未确认当前环境是否支持称呼设置，暂时不能新增。"}
              旧版仍可能自动加载已有资料，但你仍可取消已保存的称呼。
            </output>
          )}
          <div className="flex items-start justify-between gap-4 py-1.5">
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">本会话使用称呼</div>
              <p className="mt-0.5 text-meta text-muted">
                默认关闭。开启后，助手只在当前对话里用你填写的称呼，不会自己猜测你的名字。
              </p>
            </div>
            <Switch
              aria-label="本会话使用称呼"
              checked={enabled}
              disabled={busy || (!enabled && (!ready || !sessionId))}
              onCheckedChange={handleSwitchChange}
            />
          </div>
          <label htmlFor={nicknameInputId} className="mt-3 block text-meta font-medium text-muted">
            称呼
            <Input
              ref={nicknameInputRef}
              id={nicknameInputId}
              aria-label="助手称呼"
              aria-invalid={Boolean(validationError || hasControlChars)}
              className="mt-1.5"
              value={nickname}
              maxLength={80}
              disabled={busy || !ready}
              onChange={(e) => {
                const v = e.target.value;
                setNickname(v);
                if (hasPromptPrivacyControlCharacters(v)) {
                  setValidationError("称呼不能包含不可见的控制字符。");
                } else if (validationError && v.trim().length > 0 && v.trim().length <= 80) {
                  setValidationError("");
                }
              }}
              placeholder="填写你希望助手如何称呼你"
            />
          </label>
          {(validationError || hasControlChars) && (
            <p role="alert" className="mt-1.5 text-caption text-danger">
              {validationError || "称呼不能包含不可见的控制字符。"}
            </p>
          )}
          {!sessionId && (
            <p className="mt-2 text-caption text-muted">打开一个对话后，可单独为该对话设置称呼。</p>
          )}
          {enabled && profile?.nickname !== trimmed && (
            <Button
              className="mt-3"
              size="sm"
              disabled={!next || busy || !ready}
              onClick={() => request(next)}
            >
              保存新称呼
            </Button>
          )}
          {profile?.enabled && !enabled && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-meta text-muted">之前在别的对话里设置过称呼，当前对话未使用。</p>
              <Button size="sm" disabled={busy} onClick={() => request(null)}>
                取消之前的称呼
              </Button>
            </div>
          )}
          <div className="oc-surface-recessed mt-4 rounded-xl px-3.5 py-3 text-meta text-muted">
            <p className="font-medium text-fg">{ready ? "当前对话称呼" : "当前状态"}</p>
            <p className="mt-1 break-words">
              {ready
                ? enabled
                  ? `称呼：${profile!.nickname}`
                  : "未设置专属称呼"
                : "暂无法确认当前环境状态，暂时不能预览。"}
            </p>
          </div>
          <p className="mt-3 text-caption leading-relaxed text-faint">
            更改会在下一条消息生效，不会修改已经发出的聊天记录。
          </p>
          {error && (
            <Alert tone="danger" className="mt-3">
              {error}
            </Alert>
          )}
        </div>
      </section>
      <Modal
        open={Boolean(pending)}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
        size="sm"
        mobile="sheet"
        title={pending?.value ? "在当前对话使用这个称呼？" : "取消这个称呼？"}
        description="核对后再保存，取消不会修改任何设置。"
        footer={
          <>
            <Button disabled={busy} onClick={() => setPending(null)}>
              取消
            </Button>
            <Button variant="accent" loading={busy} onClick={() => void save()}>
              确认保存
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-body">
          <p>
            {pending?.value
              ? `称呼：${pending.value.nickname}`
              : ready
                ? "之后的对话不再使用这个专属称呼。"
                : "取消已保存的称呼；旧环境的画像加载仍需更新后才能停止。"}
          </p>
          <p className="text-muted">
            {pending?.value
              ? "仅对当前对话生效，不会影响其他对话。"
              : "不会改动已经发出的聊天记录。"}
          </p>
        </div>
      </Modal>
    </div>
  );
}
