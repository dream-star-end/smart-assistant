import {
  CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
  type ContainerPreviewElementTarget,
  type ContainerPreviewViewport,
  normalizeContainerPreviewViewport,
} from "@openclaude/protocol/containerPreview";
import type { ContainerWebAnnotation } from "../../lib/containerPreview";
import type { SiteItem } from "../../lib/sitesApi";

export type PreviewDevice = "desktop" | "mobile";

export type AccessProfile = {
  slug: string;
  device: PreviewDevice;
  viewport: ContainerPreviewViewport;
};

export function readAccessProfile(slug: string): AccessProfile {
  if (typeof window === "undefined") {
    return {
      slug,
      device: "desktop",
      viewport: CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
    };
  }
  const mobile =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 767px)").matches
      : window.innerWidth <= 767;
  const visualViewport = window.visualViewport;
  return {
    slug,
    device: mobile ? "mobile" : "desktop",
    viewport: normalizeContainerPreviewViewport({
      width: visualViewport?.width ?? window.innerWidth,
      height: visualViewport?.height ?? window.innerHeight,
      deviceScaleFactor: mobile ? window.devicePixelRatio : 1,
      isMobile: mobile,
    }),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function parseElementTarget(value: unknown): ContainerPreviewElementTarget | null {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    typeof value.selector !== "string" ||
    value.selector.length < 1 ||
    value.selector.length > 512 ||
    typeof value.tag !== "string" ||
    value.tag.length < 1 ||
    value.tag.length > 64 ||
    !isRecord(value.bounds)
  ) {
    return null;
  }
  const { x, y, width, height } = value.bounds;
  if (![x, y, width, height].every((item) => typeof item === "number" && Number.isFinite(item))) {
    return null;
  }
  if (Number(width) < 0 || Number(height) < 0) return null;
  const optional = (key: "role" | "ariaLabel" | "text", max: number): string | undefined => {
    const field = value[key];
    return typeof field === "string" && field.length <= max ? field : undefined;
  };
  return {
    selector: value.selector,
    tag: value.tag,
    ...(optional("role", 128) ? { role: optional("role", 128) } : {}),
    ...(optional("ariaLabel", 256) ? { ariaLabel: optional("ariaLabel", 256) } : {}),
    ...(optional("text", 512) ? { text: optional("text", 512) } : {}),
    bounds: { x: Number(x), y: Number(y), width: Number(width), height: Number(height) },
  };
}

function oneLine(value: string | undefined, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function targetOverlayStyle(
  target: ContainerPreviewElementTarget,
  viewport: ContainerPreviewViewport,
) {
  const left = Math.max(0, Math.min(100, (target.bounds.x / viewport.width) * 100));
  const top = Math.max(0, Math.min(100, (target.bounds.y / viewport.height) * 100));
  const width = Math.max(1.5, Math.min(100 - left, (target.bounds.width / viewport.width) * 100));
  const height = Math.max(1.5, Math.min(100 - top, (target.bounds.height / viewport.height) * 100));
  return { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` };
}

export function buildSiteLiveEditPrompt({
  site,
  currentUrl,
  title,
  viewport,
  annotations,
}: {
  site: SiteItem;
  currentUrl: string;
  title: string;
  viewport: ContainerPreviewViewport;
  annotations: readonly ContainerWebAnnotation[];
}): string {
  const mode = viewport.isMobile ? "移动端" : "桌面端";
  const isCollaborator = (site.accessRole ?? "owner") !== "owner";
  const sourceDir = typeof site.sourceDir === "string" ? site.sourceDir.trim() : "";
  const hasOriginSession =
    !isCollaborator &&
    typeof site.originSessionId === "string" &&
    site.originSessionId.trim().length > 0;

  let leadInstruction: string;
  if (sourceDir) {
    leadInstruction = `请按下面的站点页面元素标注修改已发布站点「${site.title}」（slug: ${site.slug}）。请直接进入工程源码目录 \`${sourceDir}\` 修改真实源码，完成后重新构建项目（如运行 \`npm run build\`）并执行 \`oc-site publish <构建产物目录> --slug ${site.slug}\` 发布上线；严禁对混淆打包后的 dist 目录运行 \`oc-site pull\` 覆盖真实源码！不要只描述方案。`;
  } else if (hasOriginSession) {
    leadInstruction = `请按下面的站点页面元素标注修改已发布站点「${site.title}」（slug: ${site.slug}）。请在当前原始开发会话的工作区中直接定位真实工程源码修改并重新构建，随后执行 \`oc-site publish <构建产物目录> --slug ${site.slug}\` 发布上线（严禁用线上混淆构建产物覆盖源码）；不要只描述方案。`;
  } else {
    const label = isCollaborator ? "协同站点" : "已发布站点";
    leadInstruction = `请按下面的站点页面元素标注修改${label}「${site.title}」（slug: ${site.slug}）。当前未关联原会话或本地源码目录，如工作区尚无源码可先运行 \`oc-site pull ${site.slug} ./${site.slug}\` 拉取线上文件（注意：拉取的可能是已压缩混淆的前端构建产物 dist，请先检查目录结构，切勿覆盖已有真实工程源码），完成修改并核验后运行 \`oc-site publish ./${site.slug} --slug ${site.slug}\` 重新发布；不要只描述方案。`;
  }

  const lines = [
    leadInstruction,
    `站点地址：${site.url}`,
    `当前页面：${currentUrl}`,
    `页面标题：${oneLine(title, 200) || site.title}`,
    `检查视口：${mode} ${viewport.width} × ${viewport.height} CSS px（DPR ${viewport.deviceScaleFactor}）`,
    ...(sourceDir ? [`工程源码目录：${sourceDir}`] : []),
    "",
  ];
  annotations.forEach((annotation, index) => {
    const target = annotation.target;
    const label = oneLine(target.ariaLabel || target.text, 160);
    lines.push(`${index + 1}. ${annotation.comment.trim().slice(0, 2_000)}`);
    lines.push(`   - 标注页面：${annotation.pageUrl}`);
    lines.push(`   - CSS 选择器：${JSON.stringify(target.selector)}`);
    lines.push(
      `   - 元素：<${target.tag}>${target.role ? `，role=${target.role}` : ""}${label ? `，内容=${JSON.stringify(label)}` : ""}`,
    );
    lines.push(
      `   - 位置：x=${Math.round(target.bounds.x)}，y=${Math.round(target.bounds.y)}，宽=${Math.round(target.bounds.width)}，高=${Math.round(target.bounds.height)} CSS px`,
    );
    if (annotation.missing) {
      lines.push("   - 注意：页面滚动或刷新后该选择器暂时未重新匹配，请结合源码确认。");
    }
  });
  return lines.join("\n");
}
