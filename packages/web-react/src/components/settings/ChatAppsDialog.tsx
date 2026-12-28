import { ArrowLeft, ArrowUpRight, Check, ChevronDown, Copy, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent } from "../../lib/agents";
import type { AuthSession } from "../../lib/types";
import { api, type QqBindingStatus } from "../../lib/api";
import { extractPrefs } from "../../lib/modelPreferences";
import { QqBindingCard } from "./QqBindingCard";
import {
  chatAppsApi,
  type AppBinding,
  type ChatAppList,
  type ChatPlatform,
  type Step,
} from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import { qrDataUrl } from "../../lib/qr";
import { userFacingError } from "../../lib/userErrorView";
import { Button, Modal, Switch } from "../ui";
import { ChatAppLogo } from "./ChatAppLogo";
import { apps, sections, status } from "./chatAppPresentation";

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
};

export default function ChatAppsDialog({ auth, agents, model, onClose, embedded = false }: Props) {
  const [rows, setRows] = useState<AppBinding[]>();
  const [shared, setShared] = useState<ChatAppList["qqShared"]>();
  const [useShared, setUseShared] = useState(false);
  const [p, setP] = useState<ChatPlatform>();
  const [scan, setScan] = useState<Step>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const alert = error || readError;
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [manual, setManual] = useState(false);
  const [copied, setCopied] = useState(false);
  const [choice, setChoice] = useState<string>();
  const [notify, setNotify] = useState<boolean>();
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
  const sharedBound = p === "qq" && !!shared?.bound;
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
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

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
          setNotify(undefined);
          setCopied(false);
        }
        setRows(list.items);
        setShared(list.qqShared);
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

  useEffect(() => {
    if (!scan || !p) return;
    const n = generation.current;
    let stop = false;
    let timer: number;
    const poll = async () => {
      if (stop || !current(n)) return;
      try {
        const result = await chatAppsApi.change(auth, p, "poll", { id: scan.id });
        if (stop || !current(n)) return;
        if (result.status === "wait") {
          timer = window.setTimeout(poll, result.interval ?? scan.interval);
          return;
        }
        if (result.status === "expired") setError("二维码已过期，请重新获取。");
        setScan(undefined);
      } catch (e) {
        if (!stop && current(n)) {
          setScan(undefined);
          setError(errorText(e));
        }
      }
    };
    timer = window.setTimeout(poll, scan.interval);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [auth, current, p, scan]);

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
  function navigate(next?: ChatPlatform) {
    generation.current++;
    if (scan && p && auth.snapshot().epoch === epoch)
      void chatAppsApi.change(auth, p, "cancel", { id: scan.id }).catch(() => {});
    setScan(undefined);
    setError("");
    setReadError("");
    setNotice("");
    setManual(false);
    setUseShared(false);
    setConfirm(false);
    setChoice(undefined);
    setGroup(undefined);
    setNotify(undefined);
    setCopied(false);
    setP(next);
  }
  async function change(action: string, data: Record<string, unknown> = {}) {
    if (!p || lock.current || auth.snapshot().epoch !== epoch) return;
    const n = ++generation.current;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await chatAppsApi.change(auth, p, action, {
        model,
        revision: row?.revision,
        ...data,
      });
      if (!current(n)) return;
      if (result.status === "scan") {
        setScan(result);
        return;
      }
      const list = await chatAppsApi.list(auth);
      if (!current(n)) return;
      setRows(list.items);
      setShared(list.qqShared);
      if (action === "remove") {
        setP(undefined);
        setConfirm(false);
        setChoice(undefined);
        setGroup(undefined);
        setNotify(undefined);
        setManual(false);
        setCopied(false);
      } else if (action === "settings") {
        setChoice(undefined);
        setGroup(undefined);
        setNotify(undefined);
        setNotice("已保存。新的消息将按这套设置处理。");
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
  const close = () => {
    navigate();
    onClose?.();
  };
  const head =
    p && app ? (
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          aria-label={embedded ? "返回消息渠道" : "返回聊天应用"}
          onClick={() => navigate()}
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
        {embedded && p && app && (
          <div className="flex items-center gap-3 border-b border-border/80 pb-3">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label="返回消息渠道"
              onClick={() => navigate()}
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
                    const a = apps[k],
                      binding = rows.find((r) => r.platform === k);
                    const old = k === "qq" && shared?.bound;
                    const manage = !!binding || old;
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
                                {binding.verified ? " · " + agentName(binding.agent) : ""}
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
                          onClick={() => navigate(k)}
                        >
                          {manage ? "管理" : "连接"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
            <p className="flex gap-2 text-caption leading-relaxed text-muted">
              <ShieldCheck className="shrink-0" size={16} />
              默认只响应已配对的本人私聊。开启助理同步后，支持的渠道私聊会进入主助理对话。可随时暂停或断开。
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
        {canConnect && app && !model && (
          <p role="status" className="rounded-xl bg-hover p-4 text-body text-muted">
            请先在对话页选择一个可用模型，再来连接{app.name}。之后可以在这里更换模型。
          </p>
        )}
        {canConnect && p && app && model && (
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
                  在手机上确认授权，完成后这里会自动更新。
                </p>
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
              <form
                className="space-y-4"
                autoComplete="off"
                onSubmit={(e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  e.currentTarget.reset();
                  void change("manual", { id: fd.get("app"), secret: fd.get("secret") });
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
                  <input required maxLength={256} name="app" className={field} autoComplete="off" />
                </label>
                <label className="block space-y-1.5">
                  <span>{secretName}</span>
                  <input
                    required
                    maxLength={1024}
                    type="password"
                    name="secret"
                    autoComplete="new-password"
                    className={field}
                  />
                </label>
                <p className="text-caption text-muted">
                  密钥加密保存，不会显示在聊天中。配对后，机器人能使用你的助手权限和积分。
                </p>
                <Button type="submit" className="w-full" loading={busy}>
                  连接并验证
                </Button>
                {app.scan && (
                  <Button
                    type="button"
                    className="w-full"
                    variant="ghost"
                    onClick={() => setManual(false)}
                  >
                    改用扫码
                  </Button>
                )}
              </form>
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
                <span className="font-medium" role="status">
                  {status(row)}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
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
              {row.state === "failed" ? (
                <p className="text-meta text-warning">
                  无法验证机器人。请断开后检查凭证和消息权限，重新连接。
                </p>
              ) : !row.verified && row.code ? (
                <div className="space-y-4">
                  <h3 className="text-section font-medium">最后一步，验证你的私聊</h3>
                  <p className="leading-relaxed text-muted">
                    打开{app.name}，把下面的配对码单独发给刚连接的机器人。请勿发到群里。
                  </p>
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-xl p-4">
                    <code className="select-all font-mono text-section">{row.code}</code>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(row.code!);
                          setCopied(true);
                        } catch {
                          setError("请长按选中并复制配对码。");
                        }
                      }}
                    >
                      {copied ? <Check size={15} /> : <Copy size={15} />}
                      {copied ? "已复制" : "复制"}
                    </Button>
                  </div>
                  <p className="text-caption text-muted">
                    配对码有效期至 {new Date(row.expires!).toLocaleTimeString()}
                    。收到回复后，这里会自动更新。
                  </p>
                </div>
              ) : (
                row.verified && (
                  <>
                    <div className="space-y-3">
                      <label className="block space-y-2">
                        默认助手
                        <select
                          className={field}
                          value={choice ?? row.agent}
                          onChange={(e) => setChoice(e.target.value)}
                        >
                          {agents
                            .filter((a) => a.ready !== false)
                            .map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <div className="space-y-1 break-words text-meta leading-relaxed text-muted">
                        <p>使用模型：{row.model}</p>
                        <p>
                          回复方式：{app.reply}
                          {p !== "wechat" && "短回复或平台受限时，直接发送普通消息。"}
                        </p>
                        <p>附件：{app.media}</p>
                        <details className="group">
                          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-md font-medium text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [&::-webkit-details-marker]:hidden">
                            附件限制与取回方式
                            <ChevronDown aria-hidden size={14} className="shrink-0 group-open:rotate-180" />
                          </summary>
                          <div className="oc-surface-recessed space-y-2 rounded-xl p-3">
                            <p>
                              每条消息最多 5 个附件，合计不超过 50 MB。单张图片上限 10 MB，单条语音上限 20 MB。若平台限制更低，以平台为准。
                            </p>
                            <p>{app.mediaTip}</p>
                            <p>
                              私聊优先直接发回附件。超限或缺少权限时，请在从简网页会话中上传或下载。
                            </p>
                          </div>
                        </details>
                      </div>
                    </div>
                    {["wecom", "feishu", "dingtalk"].includes(p) && (
                      <div className="flex items-center gap-4">
                        <div className="flex-1">
                          <div>群聊中回复我的 @</div>
                          <p className="mt-1 text-caption text-muted">
                            仅本人可发起。群成员都能看到回复和附件，私人资料请用私聊。
                          </p>
                        </div>
                        <Switch
                          checked={group ?? row.group}
                          aria-label="群聊中回复我的 @"
                          onCheckedChange={setGroup}
                        />
                      </div>
                    )}
                    {p === "qq" &&
                      shared !== null &&
                      !(sharedBound && shared?.available) &&
                      row.qqReminders !== undefined && (
                        <div className="flex items-center gap-4">
                          <div className="flex-1">
                            <div>定时任务与提醒</div>
                            <p className="mt-1 text-caption leading-relaxed text-muted">
                              触发定时任务或提醒时，私发到已配对的 QQ。受 QQ 主动消息权限限制。
                            </p>
                          </div>
                          <Switch
                            aria-label="定时任务与提醒"
                            disabled={busy}
                            checked={row.qqReminders}
                            onCheckedChange={(enabled) => void change("reminders", { enabled })}
                          />
                        </div>
                      )}
                    <div className="flex items-center gap-4">
                      <div className="flex-1">
                        <div>私聊提醒任务完成</div>
                        <p className="mt-1 text-caption leading-relaxed text-muted">
                          网页任务超过 30
                          秒，完成时只提醒本人，不发送内容。受平台主动消息权限和会话有效期限制。
                        </p>
                      </div>
                      <Switch
                        checked={notify ?? row.notify}
                        aria-label="私聊提醒任务完成"
                        onCheckedChange={setNotify}
                      />
                    </div>
                    {(choice !== undefined || group !== undefined || notify !== undefined) && (
                      <Button
                        disabled={busy}
                        variant="secondary"
                        onClick={() =>
                          void change("settings", {
                            agent: choice ?? row.agent,
                            group: group ?? row.group,
                            notify: notify ?? row.notify,
                            model: row.model,
                          })
                        }
                      >
                        保存设置
                      </Button>
                    )}
                    {model && row.model !== model && (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          void change("settings", {
                            agent: choice ?? row.agent,
                            group: group ?? row.group,
                            notify: notify ?? row.notify,
                            model,
                          })
                        }
                      >
                        改用当前模型
                      </Button>
                    )}
                    <div className="oc-surface-recessed rounded-xl p-3 text-meta leading-relaxed text-muted">
                      在私聊里发送 <code>/ping</code>{" "}
                      可测试连接，不消耗积分。发送文字后，也可以在从简的会话列表里继续聊。
                      {row.lastReply && (
                        <div>最近回复：{new Date(row.lastReply).toLocaleString()}</div>
                      )}
                    </div>
                  </>
                )
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <Button
                  variant="ghost"
                  disabled={busy}
                  className="text-danger"
                  onClick={() => setConfirm(true)}
                >
                  断开连接
                </Button>
                {row.verified && (
                  <Button
                    variant="secondary"
                    loading={busy}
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
