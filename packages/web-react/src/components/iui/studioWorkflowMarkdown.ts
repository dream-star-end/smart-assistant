/**
 * 媒体工坊工作流专属 Intelligent UI（OCV5-1378）→ Markdown / 纯文本兜底。
 */

import { WORKFLOW_NODE_SPECS } from "../../lib/studio/workflowTypes";
import type { StudioWorkflowIuiSpec } from "./studioWorkflowSchema";

function head(title?: string, subtitle?: string): string[] {
  if (!title) return subtitle ? [subtitle, ""] : [];
  return subtitle ? [`**${title}**`, subtitle, ""] : [`**${title}**`, ""];
}

function fmtSec(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

export function studioWorkflowToMarkdown(spec: StudioWorkflowIuiSpec): string {
  switch (spec.type) {
    case "studio_workflow_patch": {
      const nodeLabelByRef = new Map<string, string>();
      for (const n of spec.nodes) {
        if (n.refId) nodeLabelByRef.set(n.refId, n.label);
        if (n.id) nodeLabelByRef.set(n.id, n.label);
      }
      const modeText = spec.replace ? "替换画布" : "增量更新";
      const meta = [
        modeText,
        `${spec.nodes.length} 个节点`,
        `${spec.edges.length} 条连线`,
        ...(spec.estimatedCredits !== undefined ? [`预估 ${spec.estimatedCredits} 积分`] : []),
      ].join(" · ");
      const lines = [
        ...head(spec.title ?? "工作流修改方案", spec.subtitle),
        ...(spec.summary ? [spec.summary, ""] : []),
        meta,
        "",
        ...spec.nodes.map((n) => `- **${n.label}** (\`${WORKFLOW_NODE_SPECS[n.kind]?.label ?? n.kind}\`)`),
      ];
      if (spec.edges.length > 0) {
        lines.push(
          "",
          ...spec.edges.map((e) => {
            const fromKey = e.sourceRef ?? e.sourceNodeId ?? "?";
            const toKey = e.targetRef ?? e.targetNodeId ?? "?";
            const fromName = nodeLabelByRef.get(fromKey) ?? fromKey;
            const toName = nodeLabelByRef.get(toKey) ?? toKey;
            return `- ${fromName}.${e.sourcePort} → ${toName}.${e.targetPort}`;
          }),
        );
      }
      return lines.join("\n");
    }

    case "studio_node_inspector": {
      const lines = [...head(spec.title ?? spec.nodeLabel ?? "节点参数面板", spec.subtitle)];
      const meta = [
        spec.nodeKind ? WORKFLOW_NODE_SPECS[spec.nodeKind]?.label ?? spec.nodeKind : undefined,
        spec.nodeId ? `ID: \`${spec.nodeId}\`` : undefined,
        spec.model ? `模型: ${spec.model}` : undefined,
        spec.aspect ? `画幅: ${spec.aspect}` : undefined,
        spec.durationSec !== undefined ? `时长: ${spec.durationSec}s` : undefined,
      ].filter(Boolean);
      if (meta.length > 0) lines.push(meta.join(" · "), "");
      if (spec.prompt) lines.push(`提示词：${spec.prompt}`, "");
      for (const f of spec.fields) {
        const val = typeof f.value === "boolean" ? (f.value ? "开启" : "关闭") : String(f.value);
        lines.push(`- **${f.label}**：${val}${f.unit ? ` ${f.unit}` : ""}`);
      }
      return lines.join("\n");
    }

    case "studio_take_compare": {
      return [
        ...head(spec.title ?? (spec.nodeLabel ? `${spec.nodeLabel} · 候选对比` : "候选结果对比"), spec.subtitle),
        ...spec.takes.map((t) => {
          const tags = [
            t.recommended ? "推荐" : undefined,
            t.model,
            t.qaScore !== undefined ? `QA ${t.qaScore}` : undefined,
          ]
            .filter(Boolean)
            .join(" · ");
          return `- **v${t.version}**${t.label ? ` ${t.label}` : ""} (${t.mediaKind}${tags ? ` · ${tags}` : ""})${t.qaNote ? ` —— ${t.qaNote}` : ""}`;
        }),
      ].join("\n");
    }

    case "studio_storyboard_pro": {
      const meta = [
        `共 ${spec.shots.length} 镜`,
        `语速 ${spec.cps} 字/s`,
        ...(spec.aspect ? [`画幅 ${spec.aspect}`] : []),
      ].join(" · ");
      return [
        ...head(spec.title ?? "专业分镜脚本", spec.subtitle),
        meta,
        "",
        ...spec.shots.map((sh) => {
          const sec =
            sh.duration ?? Math.max(2, Math.round((sh.line.replace(/\s+/g, "").length || 1) / spec.cps));
          const titlePart = [sh.shotType ?? "镜头", sh.title, `~${sec}s`].filter(Boolean).join(" · ");
          const models = [sh.imageModel ? `生图:${sh.imageModel}` : undefined, sh.videoModel ? `视频:${sh.videoModel}` : undefined]
            .filter(Boolean)
            .join(" · ");
          return `${sh.no}. [${titlePart}] ${sh.line}\n   画面 Prompt: ${sh.prompt}${models ? `\n   模型: ${models}` : ""}`;
        }),
      ].join("\n");
    }

    case "studio_run_console": {
      return [
        ...head(spec.title ?? "工作流运行控制台", spec.subtitle),
        ...(spec.summary ? [spec.summary, ""] : []),
        spec.nodeIds.length > 0
          ? `监控节点：${spec.nodeIds.map((id) => `\`${id}\``).join("、")}`
          : "监控当前工作流中所有活跃节点",
      ].join("\n");
    }

    case "studio_asset_picker": {
      return [
        ...head(spec.title ?? "媒体资产选择", spec.subtitle),
        ...(spec.targetNodeId ? [`目标节点：\`${spec.targetNodeId}\`${spec.targetPort ? `.${spec.targetPort}` : ""}`, ""] : []),
        ...spec.items.map((it) => {
          const meta = [it.kind, it.durationSec !== undefined ? fmtSec(it.durationSec) : undefined, it.providerId]
            .filter(Boolean)
            .join(" · ");
          return `- **${it.name}** (${meta})${it.subtitle ? ` —— ${it.subtitle}` : ""}`;
        }),
      ].join("\n");
    }

    case "studio_project_card": {
      const kindLabel = (k: "image" | "video" | "audio") => (k === "video" ? "视频" : k === "audio" ? "音频" : "图像");
      const meta = [
        spec.status ? `状态：${spec.status}` : undefined,
        spec.aspect ? `画幅 ${spec.aspect}` : undefined,
        spec.durationSec !== undefined ? `时长 ${fmtSec(spec.durationSec)}` : undefined,
        spec.shotCount !== undefined ? `${spec.shotCount} 镜` : undefined,
        spec.nodeCount !== undefined ? `${spec.nodeCount} 节点` : undefined,
        spec.creditsUsed !== undefined ? `消耗 ${spec.creditsUsed} 积分` : undefined,
      ].filter(Boolean);
      const lines = [
        ...head(spec.title ?? "媒体工坊作品", spec.subtitle),
        ...(meta.length > 0 ? [meta.join(" · "), ""] : []),
        ...(spec.summary ? [spec.summary, ""] : []),
        ...spec.outputs.map((out, idx) => {
          const outMeta = [
            kindLabel(out.kind),
            out.resolution,
            out.durationSec !== undefined ? fmtSec(out.durationSec) : undefined,
            out.model,
          ]
            .filter(Boolean)
            .join(" · ");
          const label = out.label ?? `${kindLabel(out.kind)} ${idx + 1}`;
          return `- **${label}** (${outMeta})${out.src ? ` · ${out.src}` : ""}`;
        }),
        ...(spec.projectId ? ["", `媒体工坊项目：\`/studio/p/${spec.projectId}\``] : []),
      ];
      return lines.join("\n").trim();
    }
  }
}
