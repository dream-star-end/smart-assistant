import { ArrowLeft, ArrowUpRight, Check, Copy, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import type { Agent } from "../../lib/agents";
import type { AuthSession } from "../../lib/types";
import { api, type QqBindingStatus } from "../../lib/api";
import { extractPrefs } from "../../lib/modelPreferences";
import { QqBindingCard } from "./QqBindingCard";
import {
  chatAppsApi,
  type AppBinding,
  type ChatAppList,
  type ChatNotificationPrefs,
  type ChatPlatform,
  type Step,
} from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import { qrDataUrl } from "../../lib/qr";
import { userFacingError } from "../../lib/userErrorView";
import { Button, Modal, StatusPill, useConfirm } from "../ui";
import { BeforePairing, ChannelCheck, type Inspection } from "./ChatAppCapabilities";
import { ChatNotificationSettings, sameRouting } from "./ChatNotificationSettings";
import { ChatAppControls } from "./ChatAppControls";
import { ChatAppLogo } from "./ChatAppLogo";
import { channelHint, readyAgent, useQuietHours } from "./chatAppStatus";
import { useChatAppScan } from "./useChatAppScan";
import { apps, sections, status, statusTone } from "./chatAppPresentation";

const field =
  "min-h-11 w-full rounded-xl border border-border bg-surface px-3 text-body text-fg focus-visible:ring-2 focus-visible:ring-ring";
const errorText = (e: unknown) =>
  e instanceof ApiError && e.code?.startsWith("CHAT_APP_")
    ? userFacingError(e, "暂时无法完成操作，请稍后重试。")
    : "未能连接，请检查网络后重试。";
type Props = {
  auth: AuthSession;
  agents: Agent[];
  model?: string;
  onClose?: () => void;
  embedded?: boolean;
  /** 嵌入设置中心时向父级同步未保存修改状态，供切换分区或关闭弹窗拦截。 */
  onDirtyChange?: (dirty: boolean) => void;
};

export default function ChatAppsDialog(props: Props) {
  return <ChannelSettings key={props.auth.snapshot().epoch} {...props} />;
}

function ChannelSettings({ auth, agents, model, onClose, embedded = false, onDirtyChange }: Props) {
  const [rows, setRows] = useState<AppBinding[]>();
  const [shared, setShared] = useState<ChatAppList["qqShared"]>();
  const [useShared, setUseShared] = useState(false);
  const [p, setP] = useState<ChatPlatform>();
  const [scan, setScan] = useState<Step>();
  const [scanExpired, setScanExpired] = useState(false);
  const [assistantSync, setAssistantSync] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const alert = error || readError;
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [manual, setManual] = useState(false);
  const [copied, setCopied] = useState(false);
  const [choice, setChoice] = useState<string>();
  const [preferences, setPreferences] = useState<ChatNotificationPrefs>();
  const [preferencesFailed, setPreferencesFailed] = useState(false);
  const [draft, setDraft] = useState<{ value: ChatNotificationPrefs; expected: ChatNotificationPrefs }>();
  const [inspection, setInspection] = useState<Inspection>();
  const [ask, askDialog] = useConfirm();
  const [group, setGroup] = useState<boolean>();
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const lock = useRef(false);
  const activeScanRef = useRef<{ platform: ChatPlatform; id: string } | null>(null);
  const epoch = auth.snapshot().epoch;
  activeScanRef.current = scan?.id && p ? { platform: p, id: scan.id } : null;
  const row = rows?.find((r) => r.platform === p);
  const app = p ? apps[p] : undefined;
  const revision = row?.revision;
  const current = useCallback(
    (n: number) => generation.current === n && auth.snapshot().epoch === epoch,
    [auth, epoch],
  );
  const dirtyBinding = !!row && ((choice ?? row.agent) !== row.agent || (group ?? row.group) !== row.group);
  const dirtyRouting = !!draft;
  const hasUnsaved = dirtyBinding || dirtyRouting;
  const guardLeave = useUnsavedChangesGuard(hasUnsaved, ask, {
    title: "放弃未保存的修改？",
    body: "离开后将保留原有设置，已自动保存的提醒开关不会改变。",
    confirmText: "放弃修改",
    cancelText: "继续编辑",
    enableBeforeUnload: !embedded,
  });

  useEffect(() => {
    onDirtyChange?.(hasUnsaved);
  }, [hasUnsaved, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);
  const waiting = busy || inspection === "pending";
  const showShared = p === "qq" && !!shared && (shared.bound || (shared.available && useShared));
  const canConnect = p && !row && !showShared;
  const bindingChanged = useCallback(
    (next: QqBindingStatus) => {
      if (auth.snapshot().epoch !== epoch) return;
      setShared(next);
      setUseShared(false);
      setRetry((x) => x + 1);
    },
    [auth, epoch],
  );
  async function patchShared(patch: Record<string, unknown>) {
    const n = generation.current;
    if (!current(n)) return;
    const updated = extractPrefs(
      await api.patchPreferences(auth, { qq_proactive_push: patch.qq_proactive_push === true }),
    );
    if (current(n)) {
      setShared((prev) => (prev ? { ...prev, push: updated.qq_proactive_push !== false } : prev));
      setRetry((x) => x + 1);
    }
  }
  const routing = preferencesFailed ? undefined : preferences;
  const quiet = useQuietHours(routing?.quiet);
  const bindingRef = useRef(revision);
  bindingRef.current = revision;

  useEffect(() => {
    if (scan || confirm) return;
    let stop = false;
    let loading = false;
    let timer: number | undefined;
    let polls = 0;
    const n = generation.current;
    const active = () => !stop && current(n) && !lock.current;
    async function refresh() {
      if (!active() || loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const list = await chatAppsApi.list(auth);
        if (!active()) return;
        setReadError("");
        if (revision && !list.items.some((r) => r.platform === p && r.revision === revision)) {
          // Never carry unsaved switches over to a replacement bot.
          setChoice(undefined);
          setGroup(undefined);
          setInspection(undefined);
          setCopied(false);
        } else {
          setInspection((previous) => previous === "pending" ? "done" : previous);
        }
        readRows(list);
        const pending = list.items.some(
          (r) =>
            (!p || r.platform === p) &&
            r.state !== "failed" &&
            r.state !== "paused" &&
            (!r.verified || r.state === "connecting" || r.state === "retrying"),
        );
        if (pending) {
          // Quick feedback during pairing; back off for a slow reconnect.
          const delay = polls++ < 6 ? 2500 : 10000;
          timer = window.setTimeout(refresh, delay);
        }
      } catch (e) {
        if (!active()) return;
        setReadError(errorText(e));
        setInspection((previous) => previous === "pending" ? "failed" : previous);
        if (polls) timer = window.setTimeout(refresh, 10000);
      } finally {
        loading = false;
      }
    }
    function onVisibilityChange() {
      window.clearTimeout(timer);
      if (document.visibilityState === "visible") void refresh();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    void refresh();
    return () => {
      stop = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [auth, current, p, retry, scan, confirm, revision]);

  const scanGeneration = generation.current;
  const scanCurrent = useCallback(() => current(scanGeneration), [current, scanGeneration]);
  const scanFinished = useCallback((result: "expired" | "done" | ApiError) => {
    setScan(undefined);
    setScanExpired(result === "expired");
    if (result instanceof ApiError) setError(errorText(result));
  }, []);
  const scanStatus = useChatAppScan(auth, p, scan, scanCurrent, scanFinished);

  useEffect(
    () => () => {
      generation.current++;
      const activeScan = activeScanRef.current;
      if (activeScan && auth.snapshot().epoch === epoch) {
        activeScanRef.current = null;
        void chatAppsApi.change(auth, activeScan.platform, "cancel", { id: activeScan.id }).catch(() => {});
      }
    },
    [auth, epoch],
  );
  function readRows(list: ChatAppList) {
    setRows(list.items);
    setAssistantSync(list.assistantSync);
    if (list.items.some((item) => item.platform === p)) setScanExpired(false);
    setShared(list.qqShared);
    setPreferencesFailed(list.preferences === null);
    if (list.preferences === null) return;
    setPreferences(list.preferences);
    setDraft((old) => {
      if (!old || !list.preferences || sameRouting(old.value, list.preferences)) return undefined;
      return old;
    });
  }
  function leave(next?: ChatPlatform, closing = false) {
    if (lock.current) return;
    const n = generation.current;
    const finish = () => {
      if (!current(n)) return;
      navigate(next);
      if (closing) onClose?.();
    };
    void guardLeave(finish);
  }
  function navigate(next?: ChatPlatform) {
    generation.current++;
    if (scan && p && auth.snapshot().epoch === epoch)
      void chatAppsApi.change(auth, p, "cancel", { id: scan.id }).catch(() => {});
    setScan(undefined);
    setError("");
    setScanExpired(false);
    setReadError("");
    setNotice("");
    setManual(false);
    setUseShared(false);
    setConfirm(false);
    setChoice(undefined);
    setGroup(undefined);
    setDraft(undefined);
    setInspection(undefined);
    setCopied(false);
    setP(next);
  }
  async function saveSettings(nextModel: string) {
    if (!row || !readyAgent(agents, choice ?? row.agent)) return;
    const n = generation.current;
    if (group && !row.group) {
      const consent = await ask({
        title: "允许在群里回复？",
        body: "仅响应你在群里的 @，群成员将看到助手回复和附件。请勿在群里处理私人资料。",
        confirmText: "允许并保存",
      });
      if (consent !== true || !current(n)) return;
    }
    void change("settings", {
      agent: choice ?? row.agent,
      group: group ?? row.group,
      expected: { group: row.group, agent: row.agent, model: row.model },
      model: nextModel,
    });
  }
  async function change(action: string, data: Record<string, unknown> = {}, target = p) {
    if (!target || lock.current || auth.snapshot().epoch !== epoch) return;
    const n = ++generation.current;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await chatAppsApi.change(auth, target, action, {
        ...(action === "preferences" ? {} : { model, revision: row?.revision }),
        ...data,
      });
      if (!current(n)) return;
      if (result.status === "scan") {
        setScanExpired(false);
        setScan(result);
        return;
      }
      const list = await chatAppsApi.list(auth);
      if (!current(n)) return;
      setReadError("");
      readRows(list);
      const latest = list.items.find((r) => r.platform === target && r.revision === row?.revision);
      if (row && !latest) {
        setChoice(undefined);
        setGroup(undefined);
        setInspection(undefined);
      }
      if (action === "notify" || action === "reminders") {
        const actual = action === "notify" ? latest?.notify : latest?.qqReminders;
        if (actual !== data.enabled) setError("提醒设置未确认，请刷新后再试。");
        else setNotice((action === "notify" ? "任务完成提醒" : "定时任务与提醒") + (actual ? "已开启。" : "已关闭。"));
      } else if (action === "preferences") {
        if (list.preferences === null) return;
        if (!list.preferences || !sameRouting(list.preferences, data.preferences as ChatNotificationPrefs)) {
          setError("通知偏好未确认，请刷新后再试。");
        } else {
          setDraft(undefined);
          setNotice("通知偏好已保存。");
        }
      } else if (action === "remove") {
        setP(undefined);
        setConfirm(false);
        setChoice(undefined);
        setGroup(undefined);
        setManual(false);
        setCopied(false);
      } else if (action === "settings") {
        if (!latest || latest.agent !== data.agent || latest.group !== data.group || latest.model !== data.model) {
          setError("未能确认最新设置，请刷新后再试。");
        } else {
          setChoice(undefined);
          setGroup(undefined);
          setNotice("已保存。新的消息将按这套设置处理。");
        }
      }
    } catch (e) {
      if (current(n)) setError(errorText(e));
    } finally {
      if (current(n)) {
        lock.current = false;
        setBusy(false);
        setRetry((x) => x + 1);
      }
    }
  }
  const close = () => leave(undefined, true);
  const head =
    p && app ? (
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          aria-label={embedded ? "返回消息渠道" : "返回聊天应用"}
          onClick={() => leave()}
        >
          <ArrowLeft size={17} />
        </Button>
        <ChatAppLogo platform={p} />
        <span>{app.name}</span>
      </div>
    ) : (
      "聊天应用"
    );
  const keyName = p === "wecom" ? "Bot ID" : p === "dingtalk" ? "Client ID" : "App ID";
  const secretName = p === "wecom" ? "Secret" : p === "dingtalk" ? "Client Secret" : "App Secret";
  const body = (
    <div className="space-y-5 text-body text-fg">
        {askDialog}
        {embedded && p && app && (
          <div className="flex items-center gap-3 border-b border-border/80 pb-3">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label="返回消息渠道"
              onClick={() => leave()}
            >
              <ArrowLeft size={17} />
            </Button>
            <ChatAppLogo platform={p} />
            <span className="text-section font-semibold text-fg">{app.name}</span>
          </div>
        )}
        {embedded && !p && (
          <p className="text-meta text-muted">用你常用的聊天应用，直接找从简办事。</p>
        )}
        {alert && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-xl bg-hover p-3 text-meta text-danger"
          >
            {alert}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setRetry((x) => x + 1);
                setError("");
                setReadError("");
              }}
            >
              刷新
            </Button>
          </div>
        )}
        {notice && (
          <p role="status" className="text-meta text-success">
            {notice}
          </p>
        )}
        {!rows && !alert && (
          <div role="status" className="py-10 text-center text-muted">
            读取连接状态…
          </div>
        )}
        {rows && !p && (
          <>
            {sections.map(([section, keys]) => (
              <section key={section}>
                <h3 className="mb-2 px-1 text-meta font-medium text-muted">{section}</h3>
                <div className="oc-surface-card divide-y divide-border overflow-hidden rounded-2xl border border-border">
                  {keys.map((k) => {
                    const a = apps[k];
                    const binding = rows.find((r) => r.platform === k);
                    const old = k === "qq" && shared?.bound;
                    const manage = !!binding || old;
                    const hint = binding && channelHint(binding, agents, assistantSync, routing, quiet);
                    return (
                      <div key={k} className="flex items-center gap-3 px-3 py-3.5 sm:px-4">
                        <ChatAppLogo platform={k} />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium">{a.name}</div>
                          <div className="mt-1 break-words text-meta text-muted">
                            {binding ? (
                              <>
                                <span
                                  className={
                                    binding.verified && binding.state === "online"
                                      ? "text-success"
                                      : "text-warning"
                                  }
                                >
                                  {status(binding)}
                                </span>
                                {hint && <span> · {hint}</span>}
                              </>
                            ) : old ? (
                              shared?.available ? (
                                "已绑定 · 平台机器人"
                              ) : (
                                "平台机器人离线 · 已保留绑定"
                              )
                            ) : (
                              a.intro
                            )}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          aria-label={(manage ? "管理" : "连接") + a.name}
                          variant={manage ? "secondary" : "primary"}
                          disabled={busy}
                          onClick={() => leave(k)}
                        >
                          {manage ? "管理" : "连接"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
            {preferencesFailed && (
              <div role="alert" className="flex items-center justify-between gap-2 rounded-xl bg-hover p-3 text-meta text-warning">
                <span>暂时无法读取通知偏好。{draft ? "草稿已保留。" : ""}请重试后再修改。</span>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRetry((x) => x + 1)}>
                  重试
                </Button>
              </div>
            )}
            {preferences && (
              <ChatNotificationSettings
                rows={rows}
                busy={busy || preferencesFailed}
                preferences={preferences}
                draft={draft?.value}
                conflict={!!draft && !sameRouting(draft.expected, preferences)}
                onEdit={(value) => setDraft((old) => value ? { value, expected: old?.expected ?? preferences } : undefined)}
                onSave={(target, value) => {
                  if (draft && !preferencesFailed)
                    void change("preferences", { preferences: value, expected: draft.expected }, target);
                }}
              />
            )}
            <p className="flex items-center gap-2 text-caption text-muted">
              <ShieldCheck className="shrink-0" size={15} />
              仅响应已配对本人私聊；开启助理同步后将接入主助理。
            </p>
          </>
        )}
        {p === "qq" && shared === null && (
          <div
            className="flex items-center justify-between gap-3 text-meta text-warning"
            role="status"
          >
            暂时无法读取平台机器人绑定。
            <Button size="sm" variant="ghost" onClick={() => setRetry((x) => x + 1)}>
              重试
            </Button>
          </div>
        )}
        {showShared && shared && !confirm && !scan && (
          <>
            <QqBindingCard
              auth={auth}
              initialStatus={shared}
              prefs={{ qq_proactive_push: shared.push }}
              onPatch={patchShared}
              onBindingChange={bindingChanged}
            />
            {!shared.bound && (
              <Button variant="ghost" className="w-full" onClick={() => setUseShared(false)}>
                改用专属机器人
              </Button>
            )}
            {row && <h3 className="border-t border-border pt-4 font-medium">专属机器人</h3>}
          </>
        )}
        {canConnect && p && !scan && <BeforePairing platform={p} />}
        {canConnect && !scan && scanExpired && (
          <output className="block text-meta text-warning">二维码已过期，请重新获取。</output>
        )}
        {canConnect && app && !model && !scan && (
          <p role="status" className="rounded-xl bg-hover p-4 text-body text-muted">
            请先在对话页选择一个可用模型，再来连接{app.name}。之后可以在这里更换模型。
          </p>
        )}
        {canConnect && p && app && (model || scan) && (
          <>
            {scan?.url ? (
              <div className="space-y-3 text-center">
                <div className="text-section font-medium">使用{app.name}扫一扫</div>
                <img
                  className="mx-auto size-48 rounded-xl border border-border bg-white p-3"
                  src={qrDataUrl(scan.url, 320)}
                  alt={app.name + "授权二维码"}
                />
                <p className="text-meta text-muted" role="status">
                  {scanStatus.notice || "在手机上确认授权，完成后这里会自动更新。"}
                </p>
                {scanStatus.notice && (
                  <Button variant="secondary" onClick={scanStatus.retry}>重新查询</Button>
                )}
                <div className="flex justify-center gap-3">
                  {/^https:\/\/(open\.feishu\.cn|q\.qq\.com|liteapp\.weixin\.qq\.com)\//.test(
                    scan.url,
                  ) && (
                    <a
                      className="inline-flex min-h-11 items-center text-meta text-accent"
                      href={scan.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      本机打开授权页
                      <ArrowUpRight size={14} />
                    </a>
                  )}
                  <Button
                    variant="ghost"
                    onClick={() => {
                      navigate(p);
                      setRetry((x) => x + 1);
                    }}
                  >
                    取消扫码
                  </Button>
                </div>
              </div>
            ) : app.scan && !manual ? (
              <div className="space-y-4">
                <h3 className="text-section font-medium">在{app.name}里添加从简</h3>
                <p className="text-meta leading-relaxed text-muted">
                  {p === "wechat" ? app.guide : "扫码创建或关联专用机器人，不用复制密钥。"}
                </p>
                <div className="oc-surface-recessed rounded-xl p-4 text-meta leading-relaxed">
                  授权后，向机器人私发一次配对码。它会以你的身份调用助手，使用你的积分和工具权限。请勿转发二维码或配对码。
                </div>
                <Button className="w-full" loading={busy} onClick={() => void change("scan")}>
                  获取{app.name}二维码
                </Button>
                {app.href && (
                  <Button
                    disabled={busy}
                    className="w-full"
                    variant="ghost"
                    onClick={() => {
                      setManual(true);
                      setError("");
                    }}
                  >
                    已有机器人？手动连接
                  </Button>
                )}
              </div>
            ) : (
              <ChannelManualConnectForm
                app={app}
                keyName={keyName}
                secretName={secretName}
                busy={busy}
                onSubmit={(id, secret) => {
                  if (lock.current) return;
                  void change("manual", { id, secret });
                }}
                onUseScan={() => setManual(false)}
              />
            )}
          </>
        )}
        {p === "qq" &&
          !row &&
          shared?.available &&
          !shared.bound &&
          !useShared &&
          !scan &&
          !manual && (
            <Button
              variant="secondary"
              disabled={busy}
              className="w-full"
              onClick={() => setUseShared(true)}
            >
              使用平台机器人，无需创建
            </Button>
          )}
        {p &&
          app &&
          row &&
          (confirm ? (
            <div className="space-y-4">
              <h3 className="text-section">断开{app.name}连接？</h3>
              <p className="text-meta text-muted">
                从简会停止收发消息并移除凭证。已有会话将保留，已经开始的任务不会被取消。
              </p>
              <div className="flex justify-end gap-2">
                <Button disabled={busy} variant="secondary" onClick={() => setConfirm(false)}>
                  取消
                </Button>
                <Button loading={busy} variant="danger" onClick={() => void change("remove")}>
                  确认断开
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <StatusPill variant="pill" size="md" tone={statusTone(row)} label={status(row)} role="status" className="font-medium text-fg" />
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={waiting}
                  onClick={() => {
                    setRetry((x) => x + 1);
                    setError("");
                  }}
                >
                  <RefreshCw size={14} />
                  刷新
                </Button>
              </div>
              {row.error && (
                <p role="alert" className="text-meta text-warning">
                  {userFacingError(row.error, "暂时未能连接，请检查应用设置。")}
                </p>
              )}
              {row.verified && (
                <ChannelCheck
                  row={row}
                  inspection={inspection}
                  disabled={waiting}
                  onCheck={() => {
                    setInspection("pending");
                    setRetry((x) => x + 1);
                    setError("");
                    setNotice("");
                  }}
                />
              )}
              {row.state === "failed" ? (
                <p className="text-meta text-warning">
                  无法验证机器人。请断开后检查凭证和消息权限，重新连接。
                </p>
              ) : !row.verified && row.code ? (
                <div className="space-y-3">
                  <h3 className="text-section font-medium">发送配对码完成验证</h3>
                  <p className="text-meta text-muted">
                    在{app.name}私发给机器人（勿发群聊）：
                  </p>
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-xl p-3.5">
                    <code className="select-all font-mono text-section">{row.code}</code>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        const n = generation.current;
                        const same = () => current(n) && bindingRef.current === row.revision;
                        try {
                          await navigator.clipboard.writeText(row.code!);
                          if (same()) setCopied(true);
                        } catch {
                          if (same()) setError("请长按选中并复制配对码。");
                        }
                      }}
                    >
                      {copied ? <Check size={15} /> : <Copy size={15} />}
                      {copied ? "已复制" : "复制"}
                    </Button>
                  </div>
                  <p className="text-caption text-muted">
                    {row.expires && `有效期至 ${new Date(row.expires).toLocaleTimeString()}，`}
                    发出后自动连接，无需再点确认。
                  </p>
                </div>
              ) : (
                row.verified && (
                  <ChatAppControls
                    row={row}
                    shared={shared}
                    agents={agents}
                    assistantSync={assistantSync}
                    quiet={quiet}
                    model={model}
                    busy={waiting}
                    dirty={dirtyBinding}
                    choice={choice}
                    group={group}
                    onChoice={setChoice}
                    onGroup={setGroup}
                    onSave={(nextModel) => void saveSettings(nextModel)}
                    onToggle={(action,enabled) => void change(action,{enabled})}
                  />
                )
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <Button
                  variant="ghost"
                  disabled={waiting}
                  className="text-danger"
                  onClick={() => setConfirm(true)}
                >
                  断开连接
                </Button>
                {row.verified && (
                  <Button
                    variant="secondary"
                    loading={busy}
                    disabled={waiting}
                    onClick={() => void change(row.state === "paused" ? "resume" : "pause")}
                  >
                    {row.state === "paused" ? "恢复连接" : "暂停连接"}
                  </Button>
                )}
              </div>
            </>
          ))}
    </div>
  );

  if (embedded) return body;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={head}
      size="md"
      mobile="center"
      description={p ? undefined : "用你常用的聊天应用，直接找从简办事。"}
    >
      {body}
    </Modal>
  );
}

function ChannelManualConnectForm({
  app,
  keyName,
  secretName,
  busy,
  onSubmit,
  onUseScan,
}: {
  app: (typeof apps)[ChatPlatform];
  keyName: string;
  secretName: string;
  busy: boolean;
  onSubmit: (id: FormDataEntryValue | null, secret: FormDataEntryValue | null) => void;
  onUseScan: () => void;
}) {
  return (
    <form
      className="space-y-4"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const secret = e.currentTarget.elements.namedItem("secret");
        if (secret instanceof HTMLInputElement) secret.value = "";
        onSubmit(fd.get("app"), fd.get("secret"));
      }}
    >
      <div className="space-y-2">
        <h3 className="font-medium">准备一个专用机器人</h3>
        <p className="text-meta leading-relaxed text-muted">{app.guide}</p>
        <a
          href={app.href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center gap-1 text-meta text-accent"
        >
          打开{app.name}官方平台
          <ArrowUpRight size={15} />
        </a>
      </div>
      <label className="block space-y-1.5">
        <span>{keyName}</span>
        <input required disabled={busy} maxLength={256} name="app" className={field} autoComplete="off" />
      </label>
      <label className="block space-y-1.5">
        <span>{secretName}</span>
        <input
          required
          disabled={busy}
          maxLength={1024}
          type="password"
          name="secret"
          autoComplete="new-password"
          className={field}
        />
      </label>
      <p className="text-caption text-muted">密钥加密保存，仅用于连接此机器人。</p>
      <Button type="submit" className="w-full" loading={busy}>
        连接并验证
      </Button>
      {app.scan && (
        <Button type="button" className="w-full" variant="ghost" disabled={busy} onClick={onUseScan}>
          改用扫码
        </Button>
      )}
    </form>
  );
}
