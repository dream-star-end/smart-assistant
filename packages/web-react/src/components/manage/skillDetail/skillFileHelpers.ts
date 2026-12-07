import { buildCatalogSamplePrompts } from "../../../lib/skillCatalogMeta";
import type { SkillDetail, SkillEvalCase, SkillSummary } from "../../../lib/types";

export const SKILL_MD = "SKILL.md";

/** 切分 Markdown 顶部的 YAML Frontmatter（`--- ... ---`）。 */
export function splitYamlFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  const m = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!m) return { frontmatter: null, body: raw };
  return {
    frontmatter: m[1],
    body: raw.slice(m[0].length),
  };
}

/** 为单文件/兜底构造完整的 SKILL.md 原文（含 YAML frontmatter）。 */
export function synthesizeSkillMarkdown(skill: SkillSummary, detail: SkillDetail | null): string {
  const body = detail?.body ?? "";
  if (splitYamlFrontmatter(body).frontmatter !== null) return body;
  const lines = ["---", `name: ${skill.name}`];
  const desc = (detail?.description ?? skill.description ?? "").trim();
  if (desc) lines.push(`description: ${desc.replace(/\r?\n/g, " ")}`);
  const ver = detail?.version ?? skill.version;
  if (ver) lines.push(`version: ${ver}`);
  const tags = detail?.tags ?? skill.tags;
  if (tags && tags.length > 0) {
    lines.push("tags:");
    for (const tag of tags) lines.push(`  - ${tag}`);
  }
  lines.push("---", "", body);
  return lines.join("\n");
}

export function formatBytes(bytes?: number): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function detectCodeLanguage(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    py: "Python",
    ts: "TypeScript",
    tsx: "TSX",
    js: "JavaScript",
    jsx: "JSX",
    sh: "Shell",
    bash: "Shell",
    zsh: "Shell",
    json: "JSON",
    yaml: "YAML",
    yml: "YAML",
    toml: "TOML",
    sql: "SQL",
    css: "CSS",
    html: "HTML",
    md: "Markdown",
    txt: "Text",
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : "TEXT");
}

export function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

export type SkillFileTreeNode = {
  type: "dir" | "file";
  name: string;
  path: string;
  children?: SkillFileTreeNode[];
};

export type SkillFileResponse = {
  path: string;
  content?: string;
  isBinary?: boolean;
  truncated?: boolean;
  size?: number;
};

export type SkillFileEntry = {
  content: string;
  isBinary: boolean;
  truncated: boolean;
  size?: number;
};

export function normalizeSkillFileEntry(res: SkillFileResponse | null | undefined): SkillFileEntry {
  return {
    content: typeof res?.content === "string" ? res.content : "",
    isBinary: Boolean(res?.isBinary),
    truncated: Boolean(res?.truncated),
    size: typeof res?.size === "number" && Number.isFinite(res.size) ? res.size : undefined,
  };
}

export function flattenSkillFileTree(nodes: readonly SkillFileTreeNode[]): SkillFileTreeNode[] {
  const out: SkillFileTreeNode[] = [];
  const walk = (list: readonly SkillFileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "file") {
        out.push(node);
      } else if (node.children) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** 将扁平相对路径列表解析为嵌套目录树（SKILL.md 置顶，目录在前、文件在后）。 */
export function buildSkillFileTree(files: readonly string[] | undefined): SkillFileTreeNode[] {
  const normalized = new Set<string>();
  for (const raw of files ?? []) {
    const clean = raw.replace(/^\.?\//, "").replace(/\/+/g, "/").trim();
    if (!clean || clean.startsWith("history/")) continue;
    normalized.add(clean);
  }
  if (!normalized.has(SKILL_MD)) {
    normalized.add(SKILL_MD);
  }

  const rootChildren: SkillFileTreeNode[] = [];
  const dirMap = new Map<string, SkillFileTreeNode>();

  const ensureDir = (dirPath: string): SkillFileTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1];
    const node: SkillFileTreeNode = { type: "dir", name, path: dirPath, children: [] };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      rootChildren.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children?.push(node);
    }
    return node;
  };

  for (const filePath of normalized) {
    const parts = filePath.split("/");
    const name = parts[parts.length - 1];
    const fileNode: SkillFileTreeNode = { type: "file", name, path: filePath };
    if (parts.length === 1) {
      rootChildren.push(fileNode);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children?.push(fileNode);
    }
  }

  const sortNodes = (nodes: SkillFileTreeNode[], isRoot: boolean) => {
    nodes.sort((a, b) => {
      if (isRoot && a.path === SKILL_MD) return -1;
      if (isRoot && b.path === SKILL_MD) return 1;
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "en");
    });
    for (const node of nodes) {
      if (node.children) sortNodes(node.children, false);
    }
  };

  sortNodes(rootChildren, true);
  return rootChildren;
}

/** 优先使用评测真实用例，不足 3 条时结合目录真实场景示例句补足至 3 条。 */
export function buildSkillExamplePrompts(
  skill: SkillSummary & { category?: string | null; useCases?: readonly string[] | null },
  displayTitle: string,
  evalCases: readonly SkillEvalCase[],
): string[] {
  const prompts: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    prompts.push(trimmed);
  };

  for (const item of evalCases) {
    if (prompts.length >= 3) break;
    if (typeof item.prompt === "string") pushUnique(item.prompt);
  }

  if (prompts.length < 3) {
    const catalogPrompts = buildCatalogSamplePrompts(skill, displayTitle);
    for (const candidate of catalogPrompts) {
      if (prompts.length >= 3) break;
      pushUnique(candidate);
    }
  }

  return prompts.slice(0, 3);
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch {
    return Promise.resolve(false);
  }
}
