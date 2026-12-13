import { Clapperboard, Plus } from "lucide-react";
import { useState } from "react";
import { LazyBoundary } from "../../../components/ChunkErrorBoundary";
import { Button, useToast } from "../../../components/ui";
import { createRetryableLazy } from "../../../components/ui/retryableLazy";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import type { FlowPoolView } from "./types";

const Browser = createRetryableLazy(() => import("./FlowPoolBrowser"));
const labels = { active: "已启用", login: "需重新登录", review: "待核查", paused: "已暂停", empty: "待登录" };

export function FlowPoolSection({ view, refresh }: { view: FlowPoolView; refresh: () => void }) {
  const [editing, setEditing] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const members = view.members.filter((m) => m.status !== "empty");
  const empty = view.members.find((m) => m.status === "empty");
  const enabled = members.filter((m) => m.status === "active").length;
  const open = (slot: number | null) => { setError(""); setEditing(slot); };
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
    <section aria-label="Google Flow 服务池" className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg"><Clapperboard size={16} /></span>
          <div>
            <h2 className="text-title font-semibold text-fg">Google Flow</h2>
            <p className="text-meta text-muted">图像与视频 · {enabled} 个启用 · {view.queued} 个排队 · {view.worker ? "生成服务在线" : "生成服务离线"}</p>
          </div>
        </div>
        {empty && !editing && (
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
            {m.checkedAt && <p className="text-meta text-muted">上次验证 {new Date(m.checkedAt).toLocaleString()}</p>}
          </div>
          {m.status === "active" ? (
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => void apply(m.slot, false)}>暂停接单</Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={saving || m.busy || !!editing} onClick={() => open(m.slot)}>登录并验证</Button>
          )}
        </div>
      ))}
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
