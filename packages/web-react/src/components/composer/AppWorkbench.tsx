import { useRef, useState } from "react";
import { Button, Modal } from "../ui";
import { AppCloudPool } from "./AppCloudPool";
import { AppTestLoop } from "./AppTestLoop";
import { AppDeviceLab } from "./AppDeviceLab";
import { AppLivePreview } from "./AppLivePreview";
import { AppTestSigning } from "./AppTestSigning";
import { fileDigest, actions, appBrief, platforms, readEvidence, type Platform } from "./appEvidence";

type Props = { onDraft: (text: string) => void; onClose: () => void };
export default function AppWorkbench({ onDraft: addDraft, onClose }: Props) {
  function onDraft(text: string) {
    addDraft(text + "\n先用 oc-memory skill-view coding-suite --subfile references/app-development.md 加载平台手册，按手册固定本批工具版本；未提供该命令时使用平台内置 coding-suite。");
  }
  const [page, setPage] = useState("开发任务");
  const [chosen, setChosen] = useState<Platform[]>(["harmony", "android", "ios"]);
  const [action, setAction] = useState<keyof typeof actions>("create");
  const [brief, setBrief] = useState("");
  const [records, setRecords] = useState<ReturnType<typeof readEvidence>>([]);
  const [message, setMessage] = useState("");
  const [digest, setDigest] = useState("");
  const generation = useRef(0);
  async function loadFile(file: File, verify = false) {
    const request = ++generation.current;
    setMessage(""); setDigest("");
    if (!verify) setRecords([]);
    try {
      if (file.size > (verify ? 128 * 1024 * 1024 : 256 * 1024)) {
        setMessage(verify ? "超过 128 MB，请在本机核对 SHA-256。" : "请选择小于 256 KB 的运行记录。");
        return;
      }
      if (verify) {
        const hex = await fileDigest(file);
        if (request === generation.current) {
          setDigest(hex);
          setMessage(records.some((r) => r.hash === hex) ? "文件摘要与记录一致。" : "未找到匹配的文件摘要。");
        }
      } else {
        const results = readEvidence(await file.text());
        if (request === generation.current) setRecords(results);
      }
    } catch {
      if (request === generation.current) setMessage(verify ? "本机无法计算摘要。" : "无法识别记录，请选择 appkit 生成的 JSON。");
    }
  }
  const canSubmit = chosen.length > 0 && (action !== "create" || !!brief.trim());
  return (
    <Modal open size="lg" mobile="fullscreen" title="应用开发"
      description="使用当前会话的工作区与执行环境，按系统分别验证。"
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={<>
        <Button type="button" variant="secondary" onClick={onClose}>{page === "开发任务" ? "取消" : "关闭"}</Button>
        {page === "开发任务" && <Button type="button" variant="primary" disabled={!canSubmit} onClick={() => {
          onDraft(appBrief(action, chosen, brief)); onClose();
        }}>加入对话草稿</Button>}
      </>}>
      <div className="grid min-w-0 gap-4 text-body">
        <div className="flex flex-wrap gap-2" role="group" aria-label="工作台功能">
          {["开发任务", "测试签名", "实时预览", "真机调试", "云端设备池", "测试修复", "运行记录"].map((item) => (
            <Button key={item} type="button" variant={page === item ? "primary" : "secondary"}
              aria-pressed={page === item} onClick={() => setPage(item)}>{item}</Button>
          ))}
        </div>
        {page === "云端设备池" && <AppCloudPool onDraft={onDraft} onClose={onClose} />}
        {page === "测试修复" && <AppTestLoop onDraft={onDraft} onClose={onClose} />}
        {page === "真机调试" && <AppDeviceLab />}
        {page === "实时预览" && <AppLivePreview />}
        {page === "测试签名" && <AppTestSigning />}
        {page === "开发任务" && <>
        <fieldset><legend className="mb-2 font-medium">任务</legend>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(actions) as (keyof typeof actions)[]).map((id) => (
              <Button key={id} type="button" variant={action === id ? "primary" : "secondary"}
                aria-pressed={action === id} onClick={() => setAction(id)}>{actions[id]}</Button>
            ))}
          </div>
        </fieldset>
        <fieldset><legend className="mb-2 font-medium">目标系统 · 可多选</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {(Object.keys(platforms) as Platform[]).map((id) => (
              <label key={id} className="oc-surface-card flex cursor-pointer items-center gap-2 p-3">
                <input type="checkbox" checked={chosen.includes(id)}
                  onChange={() => setChosen((prev) => prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id])} />
                {platforms[id]}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="grid gap-2 font-medium">
          {action === "create" ? "要做什么应用？" : "补充要求（可选）"}
          <textarea className="min-h-20 rounded-xl border border-border bg-surface p-3 font-normal text-fg focus-visible:ring-2 focus-visible:ring-ring"
            rows={3} maxLength={3000} value={brief} onChange={(e) => setBrief(e.target.value)}
            placeholder={action === "create" ? "例如：能离线拍照、保存草稿的巡检应用" : "可在对话中关联已有仓库或附件"} />
        </label>
        <p className="text-meta text-muted">加入后可编辑，发送才开始。将退出网站构建模式。构建依赖匹配的工具链和已授权设备。</p>
        </>}
        {page === "运行记录" && <div className="oc-surface-recessed grid gap-2 rounded-xl p-4">
          <strong>查看运行记录</strong>
          <p className="text-meta text-muted">导入 appkit 的 JSON，在浏览器本地比对产物。不上传文件，记录由执行方提供，摘要不证明真机通过。</p>
          <input type="file" accept=".json" aria-label="选择运行记录" className="min-w-0 max-w-full"
            onChange={(event) => { const file = event.target.files?.[0]; if (file) void loadFile(file); event.target.value = ""; }} />
          {records.map((r, i) => (
            <div key={i} className="break-words border-t border-border pt-2 text-meta">
              <strong>{r.platform} · {r.state}</strong>　{r.action} {r.reason}
              {r.signer && <div className="break-all font-mono text-caption">证书 SHA-256 · {r.signer}</div>}
              {r.hash && <div className="break-all font-mono text-caption">{digest === r.hash ? "匹配 · " : ""}{r.hash}</div>}
            </div>
          ))}
          {records.some((r) => r.hash) && <label className="grid min-w-0 gap-1 text-meta">核对产物或截图
            <input type="file" className="min-w-0 max-w-full"
              onChange={(event) => { const file = event.target.files?.[0]; if (file) void loadFile(file, true); event.target.value = ""; }} />
          </label>}
          {message && <p role="status" className="text-meta">{message}</p>}
        </div>
        }
      </div>
    </Modal>
  );
}
