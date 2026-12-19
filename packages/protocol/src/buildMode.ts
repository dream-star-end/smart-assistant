export type BuildMode = "app" | "website";

export const APP_MODE_MARKER = "[应用开发模式]";
export const WEBSITE_MODE_MARKER = "[网站构建模式]";
const LEGACY_WEBSITE_LINE = "[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。";

/** Transport context is always the exact first line, never a quoted mention. */
export function parseBuildMode(text: string): { mode: BuildMode; text: string } | undefined {
  if (!text.startsWith("[")) return;
  const end = text.indexOf("\n");
  const line = end === -1 ? text : text.slice(0, end).replace(/\r$/, "");
  const mode = line === APP_MODE_MARKER ? "app"
    : line === WEBSITE_MODE_MARKER || line === LEGACY_WEBSITE_LINE ? "website" : undefined;
  if (!mode) return;
  // Keep any attached context lines and the original body, including CRLFs.
  return { mode, text: end === -1 ? "" : text.slice(end + 1).replace(/^\r?\n/, "") };
}
