import { ApiError, AuthEpochStaleError, api } from "./api";
import { taskboardApi } from "./taskboard";
import type { AuthSession } from "./types";

/**
 * P5b：把一条回答存到项目（「记住这条」→ 项目记忆；「存为项目技能」→ 用户技能 + 项目技能清单）。
 * 纯流程，不碰 React。两条流程都绑定发起时的身份：每次请求前后检查 identityChanged()，
 * 一旦换号/登出就停（返回 aborted），不把 A 账号里点的东西写进 B 账号（同 projectFileUpload）。
 */

/** 记忆正文上限：够放一段完整回答，又不会把整篇长文塞进每轮都要读的项目记忆。 */
export const MEMORY_CONTENT_MAX = 4000;
/** 技能名规则，与 storage/skillStore validateSkillName 一致。 */
export const SKILL_NAME_MAX = 64;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
export const SKILL_DESCRIPTION_MAX = 1024;
/** 记忆文件名规则，与 storage/memoryFrontmatter MEMORY_FILE_RE 一致（不含 .md）。 */
export const MEMORY_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;

/** 第一行有字的内容，去掉 Markdown 标题/列表/强调记号，最多 max 个字符。 */
export function firstLine(text: string, max = 60): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, "")
      .replace(/[*_`~]+/g, "")
      .trim();
    if (line) return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
  }
  return "";
}

/** 只留 ASCII 字母数字，其余合成单个连字符，小写，最长 max。中文标题会得到空串。 */
export function asciiSlug(text: string, max: number): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

function ymd(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
}

/** 4 位稳定 base36 哈希，用于给中文标题生成稳定且不易冲突的 ASCII 后缀。 */
function stableTag(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 36 ** 4).toString(36).padStart(4, "0");
}

/**
 * 记忆文件名（不含 .md）：第一行/标题的英文部分 + 日期 + 4 位后缀。
 * 传入 rand 时按 rand 生成随机后缀；未传 rand 时对标题做稳定哈希，中文标题得到稳定的 note-YYYYMMDD-xxxx。
 */
export function memorySlugFor(text: string, now = new Date(), rand?: () => number): string {
  const line = firstLine(text, 200);
  const base = asciiSlug(line, 40) || "note";
  const suffix = rand
    ? Math.floor(rand() * 36 ** 4)
        .toString(36)
        .padStart(4, "0")
    : stableTag(line || text.trim() || "note");
  return `${base}-${ymd(now)}-${suffix}`;
}

/** 若用户修改了记忆标题且正文首行不是该标题，把标题作为一级标题写进正文顶部（不超过上限）。 */
export function composeMemoryContent(title: string, content: string): string {
  const body = content.trim();
  const heading = title.trim();
  if (!heading || !body) return body;
  if (firstLine(body, 60) === heading) return body;
  const combined = `# ${heading}\n\n${body}`;
  return combined.length <= MEMORY_CONTENT_MAX ? combined : body;
}

export function trimForMemory(text: string): string {
  const t = text.trim();
  return t.length > MEMORY_CONTENT_MAX ? `${t.slice(0, MEMORY_CONTENT_MAX).trimEnd()}\n…` : t;
}

export function validateMemorySlug(slug: string): string | null {
  const s = slug.trim();
  if (!s) return "请填写文件名";
  if (!MEMORY_SLUG_RE.test(s)) return "文件名只能用英文字母、数字、- 和 _，最长 61 个字符";
  if (s.toLowerCase() === "project" || s.toLowerCase() === "user") return "这个文件名是保留的，换一个";
  return null;
}

/**
 * 技能 ID：优先取标题里的英文词；纯中文标题生成稳定的 skill-YYYYMMDD-xxxx，避免同日多个中文技能撞名。
 */
export function skillNameFor(text: string, now = new Date()): string {
  const line = firstLine(text, 200);
  const ascii = asciiSlug(line, 48);
  if (ascii) return ascii;
  if (!line) return `project-skill-${ymd(now)}`;
  return `skill-${ymd(now)}-${stableTag(line)}`;
}

/** 若用户填写了不同于正文首行的技能名称，且正文尚未以一级标题开头，则补为一级标题以便展示人话标题。 */
export function composeSkillBody(title: string, body: string): string {
  const trimmed = body.trim();
  const heading = title.trim();
  if (!heading || !trimmed) return trimmed;
  if (firstLine(trimmed, 60) === heading || /^#\s+/.test(trimmed)) return trimmed;
  return `# ${heading}\n\n${trimmed}`;
}

export function validateSkillName(name: string): string | null {
  if (!name) return "请填写技能 ID";
  if (name.length > SKILL_NAME_MAX) return `技能 ID 最长 ${SKILL_NAME_MAX} 个字符`;
  if (!SKILL_NAME_RE.test(name)) return "技能 ID 只能用小写英文字母、数字和 -，且不能以 - 开头";
  return null;
}

export function validateSkillDescription(description: string): string | null {
  const d = description.trim();
  if (!d) return "请写一句什么时候用这个技能";
  if (d.length > SKILL_DESCRIPTION_MAX) return `说明最长 ${SKILL_DESCRIPTION_MAX} 个字符`;
  return null;
}

export type SaveGuard = {
  auth: AuthSession;
  boardProjectId: string;
  /** 确保项目看板已在容器里建好（与项目主页同一条路径）；失败时自己提示，返回 false。 */
  prepareBoard: () => Promise<boolean>;
  /** 发起时的身份已经变了（换号 / 登出 / token epoch 推进）。 */
  identityChanged: () => boolean;
};

export type SaveOutcome =
  | { kind: "saved" }
  | { kind: "aborted" }
  | { kind: "board_unavailable" }
  | { kind: "name_taken" }
  /** 技能已建好，但两次都没能写进项目技能清单（项目设置被并发修改）。 */
  | { kind: "overlay_conflict" };

const ABORTED: SaveOutcome = { kind: "aborted" };

function stale(e: unknown, g: SaveGuard): boolean {
  return e instanceof AuthEpochStaleError || g.identityChanged();
}

async function prepare(g: SaveGuard): Promise<SaveOutcome | null> {
  if (g.identityChanged()) return ABORTED;
  const ok = await g.prepareBoard();
  if (g.identityChanged()) return ABORTED;
  return ok ? null : { kind: "board_unavailable" };
}

export async function saveMessageAsProjectMemory(
  g: SaveGuard,
  input: { slug: string; content: string; sessionId?: string | null },
): Promise<SaveOutcome> {
  const early = await prepare(g);
  if (early) return early;
  try {
    await taskboardApi.createProjectMemory(g.auth, g.boardProjectId, {
      slug: `${input.slug.trim()}.md`,
      content: input.content,
      ...(input.sessionId ? { sourceSession: input.sessionId } : {}),
    });
  } catch (e) {
    if (stale(e, g)) return ABORTED;
    throw e;
  }
  return g.identityChanged() ? ABORTED : { kind: "saved" };
}

export async function saveMessageAsProjectSkill(
  g: SaveGuard,
  input: { name: string; description: string; body: string },
): Promise<SaveOutcome> {
  const early = await prepare(g);
  if (early) return early;
  try {
    // 只建新的：服务端在同一把锁里查重并写入，同名（包括另一个标签页刚建的）返回 412。
    if (g.identityChanged()) return ABORTED;
    try {
      await api.createSkill(g.auth, input.name, {
        description: input.description.trim(),
        body: input.body,
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 412) return g.identityChanged() ? ABORTED : { kind: "name_taken" };
      throw e;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (g.identityChanged()) return ABORTED;
      const ctx = await taskboardApi.getProjectContext(g.auth, g.boardProjectId);
      if (g.identityChanged()) return ABORTED;
      const overlay = Array.isArray(ctx.skillOverlay)
        ? (ctx.skillOverlay as unknown[]).filter((n): n is string => typeof n === "string")
        : [];
      if (overlay.includes(input.name)) return { kind: "saved" };
      try {
        await taskboardApi.putProjectContext(g.auth, g.boardProjectId, {
          expectedVersion: typeof ctx.version === "number" ? ctx.version : 0,
          skillNames: [...overlay, input.name],
        });
        return g.identityChanged() ? ABORTED : { kind: "saved" };
      } catch (e) {
        // 版本冲突：别处刚改过项目设置。重新读一次再试，仍冲突就交给调用方说明。
        if (e instanceof ApiError && e.status === 409) continue;
        throw e;
      }
    }
    return { kind: "overlay_conflict" };
  } catch (e) {
    if (stale(e, g)) return ABORTED;
    throw e;
  }
}
