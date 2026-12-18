import type { HostMoveIssue, HostMovePreflight, HostMoveTier } from "@openclaude/protocol/selfhostGovernance";
import { ArrowRight, Download, HardDrive, ScanLine } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card } from "../../../components/ui";
import { inspectHostMove } from "../../../lib/api/governanceApi";
import { ApiError } from "../../../lib/api/http";
import { adminSession } from "../../auth";
import { PageHeader } from "../../components";

const tiers: Record<HostMoveTier, string> = {
  full: "全库备份", core: "精简备份", coreOffsite: "异地精简备份",
};
const remedies: Record<HostMoveIssue, string> = {
  core: "核对精简备份任务及最近一次成功时间，要求不超过 36 小时。",
  coreOffsite: "检查异地精简备份的存储和传输记录，要求不超过 36 小时。",
  full: "重新取得 8 天内成功的全库备份。精简备份不能替代全库。",
  full_receipt: "缺少全库密文回读凭据。需从独立存储验读，并在隔离环境解密恢复。",
  volumes: "逐户核对五类卷的归属、创建时间和缺项。不要自动补空卷或删除孤立卷。",
  topology: "当前不符合单机本地部署条件。请核对计算节点、远程绑定和未完成的迁移。",
};

function time(value: string | null) {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "无成功记录";
}

function outcome(item: HostMovePreflight["backup"][HostMoveTier]) {
  if (item.passed) return "最近任务正常";
  if (item.result === "skipped_over_cap") return "超出容量上限，已跳过";
  if (item.result === "skipped_low_disk") return "磁盘空间不足，已跳过";
  if (item.result === "skipped_deploy_busy") return "发布占用，已跳过";
  if (item.result === "ok" && !item.fresh) return "超出有效期";
  return "未确认成功";
}

function download(report: HostMovePreflight) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `v5-preflight-${report.release.slice(0, 9)}-${Date.parse(report.capturedAt)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SourceReport({ data }: { data: HostMovePreflight }) {
  const { volumes, backup, issues } = data;
  const stats = [
    ["已安装用户", volumes.installedUsers, `${volumes.noActiveContainer} 户无活动容器，也要保留`],
    ["实际卷 / 应有卷", `${volumes.observed} / ${volumes.expected}`, issues.includes("volumes") ? "卷元数据有异常" : "每户五类卷，未读取内容"],
    ["数据库占用", `${(data.databaseBytes / 2 ** 30).toFixed(1)} GiB`, "不是备份大小或目标空间需求"],
    ["源机 Docker 可用", `${data.dockerFreeGiB} GiB`, "不代表异地备份剩余额度"],
  ] as const;
  return (
    <>
      <Card className="space-y-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-title font-semibold text-fg" role="status">
              {issues.length ? `源机有 ${issues.length} 项待处理` : "源机基础检查未发现阻断项"}
            </h2>
            <p className="mt-1 text-meta text-muted">检查于 {time(data.capturedAt)} · 版本 {data.release.slice(0, 9)}</p>
          </div>
          <Button size="sm" variant="secondary" onClick={() => download(data)}>
            <Download size={14} />下载脱敏报告
          </Button>
        </div>
        {backup.full.result === "skipped_over_cap" && (
          <p className="rounded-lg bg-warning-soft/70 p-3 text-body text-fg">
            全库备份超出存储上限。请保留旧副本，先确认能容纳新旧两代的独立存储，再生成新备份。
          </p>
        )}
        {issues.length > 0 && (
          <ul className="list-disc space-y-2 pl-5 text-body text-fg">
            {issues.map((key) => <li key={key}>{remedies[key]}</li>)}
          </ul>
        )}
        <p className="text-meta text-muted">这不是接管许可。机器配对、外部依赖、隔离恢复、停写证明和本人授权仍须单独核验。</p>
      </Card>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {stats.map(([label, value, note]) => (
          <div key={label} className="rounded-xl border border-border p-4">
            <dt className="text-meta text-muted">{label}</dt>
            <dd className="my-1 text-xl font-semibold tabular-nums text-fg">{value}</dd>
            <dd className="text-meta text-muted">{note}</dd>
          </div>
        ))}
      </dl>
      <Card className="space-y-3 p-4 sm:p-5">
        <h2 className="text-title font-semibold text-fg">备份记录</h2>
        {(Object.keys(tiers) as HostMoveTier[]).map((key) => (
          <div key={key} className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <div>
              <div className="text-body font-medium text-fg">{tiers[key]}</div>
              <p className="mt-1 text-meta text-muted">上次成功：{time(backup[key].lastOkAt)}</p>
            </div>
            <Badge tone={backup[key].passed ? "success" : "warning"}>{outcome(backup[key])}</Badge>
          </div>
        ))}
        <p className="text-meta text-muted">仅核对源机状态记录，不下载备份。{backup.full.receiptPresent ? "已有密文回读摘要，仍需验证可恢复性。" : "未见全库密文回读摘要。"}</p>
      </Card>
      <Card className="space-y-2 p-4 text-body text-muted sm:p-5">
        <h2 className="text-title font-semibold text-fg">换机范围与限制</h2>
        <p>未安装 {data.neverInstalled} 户，安装记录中已删除 {volumes.excludedDeleted} 户。另有 {data.localSqliteCandidates} 个宿主本地库候选需核实。</p>
        <p>同集群另有 {data.otherDatabases} 个数据库，不纳入迁移。{data.commercialBackupTimerActive ? "本机还负责商业版备份调度，需单独交接。" : "未检测到运行中的商业版备份定时器。"}</p>
        <p>默认按停写后迁移单库评估。{!data.logicalWal || data.identityGaps > 0 ? "不满足快速复制条件。" : "快速复制尚需另行评估。"}
          {!data.logicalWal && "未开启逻辑复制。"}{data.identityGaps > 0 && `${data.identityGaps} 张表缺少复制标识。`}</p>
        <p className="break-all pt-2 text-meta">源机范围摘要（非审批凭据）：{data.scopeDigest}</p>
      </Card>
    </>
  );
}

export default function HostMovePage() {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<HostMovePreflight | null>(null);
  const [error, setError] = useState("");
  useEffect(() => () => { request.current?.abort(); }, []);

  const inspect = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setReport(null);
    setError("");
    try {
      const result = await inspectHostMove(adminSession, controller.signal);
      if (result?.domain !== "oc-v5-source-preflight/v1" || result.canCutover !== false) throw new Error();
      if (!controller.signal.aborted) setReport(result);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof ApiError && err.status === 429
          ? "检查过于频繁，请稍等 5 秒再试。"
          : "未能完整读取源机状态。请确认管理权限和源机服务正常，再重新检查。");
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        title="迁移与恢复"
        desc="个人版 · 只读检查源机，不停服、不上传文件，也不会启动迁移。"
        icon={HardDrive}
        actions={
          <Button variant="primary" size="sm" loading={busy} onClick={() => void inspect()}>
            {!busy && <ScanLine size={15} />}{busy ? "正在检查" : report || error ? "重新检查" : "一键预检"}
          </Button>
        }
      />
      {error && <p role="alert" className="rounded-xl bg-warning-soft/50 p-4 text-body text-fg">{error}</p>}
      {busy && <p role="status" className="text-body text-muted">正在核对用户、存储卷和备份记录…</p>}
      {report && <SourceReport data={report} />}
      {!report && !busy && (
        <Card className="space-y-3 p-5">
          <h2 className="text-title font-semibold text-fg">换机前先确认三件事</h2>
          {["已安装用户的五类卷是否齐全，包括当前没有运行容器的用户。", "最近的全库备份是否成功，有没有密文回读凭据。", "哪些数据库、外部服务和备份任务需要另行处理。"].map((item) => (
            <p key={item} className="flex items-start gap-2 text-body text-muted"><ArrowRight size={15} className="mt-0.5 shrink-0" />{item}</p>
          ))}
          <p className="text-meta text-muted">可下载不含用户标识和密钥的 JSON 报告。报告不代表目标机已就绪。</p>
        </Card>
      )}
    </div>
  );
}
