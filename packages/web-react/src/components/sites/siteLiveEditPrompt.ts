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

const ELEMENT_TAG_LABELS: Record<string, string> = {
  h1: "标题",
  h2: "标题",
  h3: "标题",
  h4: "标题",
  h5: "标题",
  h6: "标题",
  p: "文字",
  span: "文字",
  label: "文字",
  strong: "文字",
  em: "文字",
  button: "按钮",
  a: "链接",
  img: "图片",
  svg: "图片",
  picture: "图片",
  figure: "图片",
  input: "输入框",
  textarea: "输入框",
  select: "输入框",
  nav: "导航栏",
  header: "顶部栏",
  footer: "页脚",
  section: "内容区",
  article: "内容区",
  main: "内容区",
  aside: "内容区",
  ul: "列表",
  ol: "列表",
  li: "列表",
  form: "表单",
  table: "表格",
};

export function friendlyElementTag(tag: string): string {
  const normalized = tag.trim().toLowerCase();
  return ELEMENT_TAG_LABELS[normalized] ?? "页面元素";
}

export function describeElementTarget(target: ContainerPreviewElementTarget): {
  kindLabel: string;
  readableText: string;
  primaryLabel: string;
} {
  const kindLabel = friendlyElementTag(target.tag);
  const readableText = oneLine(target.ariaLabel || target.text, 160);
  return {
    kindLabel,
    readableText,
    primaryLabel: readableText || kindLabel,
  };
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

  let publishConstraint: string;
  if (sourceDir) {
    publishConstraint = `请直接进入工程源码目录 \`${sourceDir}\` 修改真实源码，完成后重新构建项目（如运行 \`npm run build\`）并执行 \`oc-site publish <构建产物目录> --slug ${site.slug}\` 发布上线；严禁对混淆打包后的 dist 目录运行 \`oc-site pull\` 覆盖真实源码！不要只描述方案。`;
  } else if (hasOriginSession) {
    publishConstraint = `请在当前原始开发会话的工作区中直接定位真实工程源码修改并重新构建，随后执行 \`oc-site publish <构建产物目录> --slug ${site.slug}\` 发布上线（严禁用线上混淆构建产物覆盖源码）；不要只描述方案。`;
  } else {
    const label = isCollaborator ? "协同站点" : "已发布站点";
    publishConstraint = `当前${label}未关联原会话或本地源码目录，如工作区尚无源码可先运行 \`oc-site pull ${site.slug} ./${site.slug}\` 拉取线上文件（注意：拉取的可能是已压缩混淆的前端构建产物 dist，请先检查目录结构，切勿覆盖已有真实工程源码），完成修改并核验后运行 \`oc-site publish ./${site.slug} --slug ${site.slug}\` 重新发布；不要只描述方案。`;
  }

  const intentLines: string[] = [
    `请帮我修改网站「${site.title}」的以下页面内容，完成后验证效果并直接发布上线：`,
    "",
  ];

  const techAnnotations: string[] = [];

  annotations.forEach((annotation, index) => {
    const target = annotation.target;
    const { kindLabel, readableText } = describeElementTarget(target);
    const shortSnippet = readableText ? oneLine(readableText, 36) : "";
    const elementBadge = shortSnippet ? `${kindLabel}「${shortSnippet}」` : kindLabel;
    intentLines.push(`${index + 1}. 【${elementBadge}】${annotation.comment.trim().slice(0, 2_000)}`);

    const rect = `(${Math.round(target.bounds.x)},${Math.round(target.bounds.y)},${Math.round(target.bounds.width)}×${Math.round(target.bounds.height)})`;
    const parts = [
      `page=${annotation.pageUrl}`,
      `selector=${JSON.stringify(target.selector)}`,
      `tag=<${target.tag}>`,
      ...(target.role ? [`role=${target.role}`] : []),
      ...(readableText ? [`text=${JSON.stringify(readableText)}`] : []),
      `rect=${rect}`,
      ...(annotation.missing ? ["note=选择器暂未重新匹配，请结合源码确认"] : []),
    ];
    techAnnotations.push(`  ${index + 1}. ${parts.join(" | ")}`);
  });

  const detailLines = [
    "<details>",
    "<summary>页面定位与发布参考（供 AI 自动解析，无需手动修改）</summary>",
    "",
    `- 站点：${site.title}（slug: ${site.slug}，地址：${site.url}）`,
    `- 页面：${oneLine(title, 200) || site.title}（${currentUrl}）`,
    `- 视口：${mode} ${viewport.width} × ${viewport.height} CSS px（DPR ${viewport.deviceScaleFactor}）`,
    ...(sourceDir ? [`- 源码目录：${sourceDir}`] : []),
    `- 发布约束：${publishConstraint}`,
    "- 标注定位：",
    ...techAnnotations,
    "</details>",
  ];

  return [...intentLines, "", ...detailLines].join("\n");
}
