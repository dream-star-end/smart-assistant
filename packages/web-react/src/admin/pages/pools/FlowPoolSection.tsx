import { Clapperboard, Plus } from "lucide-react";
import { useState, useRef } from "react";
import { LazyBoundary } from "../../../components/ChunkErrorBoundary";
import { Button, useToast } from "../../../components/ui";
import { createRetryableLazy } from "../../../components/ui/retryableLazy";
import { TimeAgo } from "../../components";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import type { FlowPoolView } from "./types";

const Browser = createRetryableLazy(() => import("./FlowPoolBrowser"));
const labels = { active: "已启用", login: "需重新登录", review: "待核查", paused: "已暂停", empty: "待登录" };

export function FlowPoolSection({ view, refresh }: { view: FlowPoolView; refresh: () => void }) {
  const [editing, setEditing] = useState<number | null>(null);
  const [musicSlot, setMusicSlot] = useState<number | null>(null);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [verified, setVerified] = useState<{slot: number; direct?: boolean} | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const members = view.members.filter((m) => m.status !== "empty");
  const empty = view.members.find((m) => m.status === "empty");
  const enabled = members.filter((m) => m.status === "active").length;
  const open = (slot: number | null) => { setError(""); setEditing(slot); };
  const openMusic = (slot: number | null) => {
    setError("");
    setVerified(null);
    setMusicSlot(slot);
  };
  const checkMusic = async (slot: number) => {
    setSaving(true);
    setError("");
    try {
      if (release.current && !await release.current()) {
        setError("音乐窗口仍在接管中。请在顶栏点「仅交还」后重试，无需重新登录。");
        return;
      }
      const result = await adminSend<{ musicLogin: boolean; direct?: boolean }>("PATCH", "/pools/google-flow", { slot, action: "verify-music-login" });
      if (result.musicLogin !== true) throw new Error("未确认音乐登录");
      setMusicSlot(null);
      setVerified({slot, direct: result.direct});
    } catch (e) {
      setError(apiErrorMessage(e, "音乐专窗暂时无法验证，请确认已交还控制后再试。"));
    } finally {
      setSaving(false);
    }
  };
  const setMusic = async (slot: number, active: boolean) => {
    setSaving(true);
    setError("");
    try {
      await adminSend("PATCH", "/pools/google-flow", { slot, active, channel: "music" });
      setVerified(null);
      toast(active ? "音乐已启用，可在画布和导演对话中配乐" : "音乐已暂停，图像和视频不受影响", "success");
      refresh();
    } catch (e) {
      setError(apiErrorMessage(e, "请检查 Flow Music 会员状态后重试。"));
    } finally {
      setSaving(false);
    }
  };
  const apply = async (slot: number, active: boolean) => {
    setSaving(true);
    setError("");
    try {
      await adminSend("PATCH", "/pools/google-flow", { slot, active });
      setEditing(null);
      toast(active ? "登录已验证，已加入服务池" : "已停止接收新任务", "success");
      refresh();
    } catch (e) {
      setError(apiErrorMessage(e, "请完成账号登录并交还控制，再验证连接。"));
    } finally {
      setSaving(false);
    }
  };
  return (
    <section aria-label="Google Flow 服务池" className="oc-surface-card flex flex-col gap-3 rounded-xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg"><Clapperboard size={16} /></span>
          <div>
            <h2 className="text-title font-semibold text-fg">Google Flow</h2>
            <p className="text-meta text-muted">图像与视频 · {enabled} 个启用 · {view.queued} 个排队 · {view.worker ? "生成服务在线" : "生成服务离线"}</p>
          </div>
        </div>
        {empty && !editing && !musicSlot && (
          <Button size="sm" variant="primary" onClick={() => open(empty.slot)}><Plus size={14} />接入服务账号</Button>
        )}
      </div>
      <p className="text-sm text-muted">
        {view.allUsers ? "全体已登录用户" : "实例白名单内的用户"}可在工坊和导演对话中直接生成，按使用者计费。只接入获准共享的服务账号，不使用个人账号。
      </p>
      {view.managed && !enabled && <p className="text-sm text-muted">暂无可派单账号，服务已暂停，不会切换到私人浏览器。</p>}
      {members.map((m) => (
        <div key={m.slot} className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div>
            <span className="text-sm font-medium text-fg">服务账号 {m.slot} · {labels[m.status]}{m.busy ? " · 使用中" : ""}</span>
            {m.retention && (
              <p className="text-meta text-muted" title="仅限新任务。交付满 24 小时后清理上游项目或侧聊，保留歌曲；确认未提交的空项目保留 72 小时。归属不明或内容变化时不删。已清理和待核查记录保留 30 天。">
                自动清理 · 待处理 {m.retention.pending} · 已清理 {m.retention.cleaned} · 待核查 {m.retention.review}
              </p>
            )}
            {m.checkedAt && (
              <p className="text-meta text-muted">
                上次验证 <TimeAgo value={m.checkedAt} className="text-meta" />
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
          {verified?.slot === m.slot && !m.music && (
            <output className="text-meta text-fg">
              {verified.direct === false
                ? "音乐登录已验证，无需重新登录。点「启用订阅配乐」检查新版 Producer，每次作曲会新建独立侧聊，不使用主对话。"
                : "音乐登录已验证。启用订阅配乐时会单独检查作曲入口与会员权益。"}
            </output>
          )}
          {m.status === "active" && (
            <>
              <span className="text-meta text-muted">{m.musicBusy ? "音乐处理中" : m.music ? "音乐已启用" : "音乐未启用"}</span>
              <Button size="sm" variant={m.music ? "secondary" : "primary"}
                title="验证不扣额度，生成使用服务账号积分。每人每天最多 10 次共享音频请求。"
                disabled={saving || !!editing || !!musicSlot || m.musicBusy}
                onClick={() => void setMusic(m.slot, !m.music)}>{m.music ? "暂停音乐" : "启用订阅配乐"}</Button>
            </>
          )}
          {!m.music && <Button size="sm" variant="secondary" disabled={saving || !!editing || !!musicSlot || m.musicBusy} onClick={() => openMusic(m.slot)}>授权音乐</Button>}
          {m.status === "active" ? (
            <Button size="sm" variant="secondary" disabled={saving || !!musicSlot} onClick={() => void apply(m.slot, false)}>暂停接单</Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={saving || m.busy || !!editing || !!musicSlot} onClick={() => open(m.slot)}>登录并验证</Button>
          )}
          </div>
        </div>
      ))}
      {musicSlot && (
        <div className="flex flex-col gap-3 border-t border-border pt-3" role="group" aria-label="Flow Music 授权">
          <p className="text-sm text-fg">服务账号 {musicSlot} · 音乐专用窗口。图像与视频继续接单，无需暂停或退出原账号。</p>
          <p className="text-sm text-muted">已看到 Producer 或音乐创作页？直接点「验证音乐登录」，不生成歌曲、不扣额度。若另一标签页正在接管，请在该页点「仅交还」。首次登录请用同一 Google 账号并授权 Google One benefits。</p>
          <LazyBoundary fallback={<output>正在连接音乐窗口…</output>}>
            <Browser key={"music-" + musicSlot} slot={musicSlot} music releaseOnlyRef={release} />
          </LazyBoundary>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" disabled={saving} onClick={() => void checkMusic(musicSlot)}>{saving ? "验证中…" : "验证音乐登录"}</Button>
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => openMusic(null)}>收起</Button>
          </div>
        </div>
      )}
      {editing && (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <p className="text-sm text-fg">服务账号 {editing}：完成 Google 登录，进入 Flow 项目后交还控制，再验证启用。验证不消耗生成点数。</p>
          <LazyBoundary fallback={<output>正在连接专用窗口…</output>}><Browser key={editing} slot={editing} /></LazyBoundary>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" disabled={saving || !view.worker} onClick={() => void apply(editing, true)}>{saving ? "验证中…" : "验证并启用"}</Button>
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => open(null)}>取消</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </section>
  );
}
