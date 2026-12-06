import { ApiError, apiErrorMessage } from "../../lib/api";

/** 与后端 `packages/storage/src/skillStore.ts` 保持一致的技能描述字符上限。 */
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

export interface SkillDescriptionValidation {
  length: number;
  isEmpty: boolean;
  isTooLong: boolean;
  error: string | null;
}

/** 校验技能描述（与后端 `description required, max 1024 chars` 契约一致）。 */
export function validateSkillDescription(raw: string): SkillDescriptionValidation {
  const length = raw.trim().length;
  const isEmpty = length === 0;
  const isTooLong = length > MAX_SKILL_DESCRIPTION_LENGTH;
  const error = isEmpty
    ? "请填写技能描述（触发该技能的重要依据）"
    : isTooLong
      ? `技能描述不能超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 个字符（当前已超出 ${length - MAX_SKILL_DESCRIPTION_LENGTH} 字）`
      : null;
  return { length, isEmpty, isTooLong, error };
}

function extractRawErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: unknown; message?: unknown } | undefined;
    const parts = [
      typeof body?.error === "string" ? body.error : "",
      typeof body?.message === "string" ? body.message : "",
      err.message,
    ].filter(Boolean);
    return parts.join(" | ");
  }
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "";
}

/**
 * 将后端技能校验/保存接口可能返回的英文原文映射为清晰的消费级中文提示。
 * 覆盖：平台内置保留名冲突、同名已存在、描述必填/1024 字符超限、标识（slug）格式/长度、版本与范围错误等。
 */
export function formatSkillErrorMessage(
  err: unknown,
  fallback: string,
  context?: { slug?: string },
): string {
  const slugHint = context?.slug?.trim() || "";
  if (err instanceof ApiError && err.status === 412) {
    return slugHint
      ? `技能标识「${slugHint}」已存在，请修改标识后重试。`
      : "同名技能已存在，请修改标识后重试。";
  }

  const raw = extractRawErrorText(err);
  if (raw) {
    // 1. 平台保留名冲突：name 'xxx' reserved for platform baseline / agent-seed skill
    if (/\breserved\b/i.test(raw)) {
      const matchedName =
        /name\s+['"`]?([a-z0-9._-]+)['"`]?\s+reserved/i.exec(raw)?.[1] ?? slugHint;
      return matchedName
        ? `技能标识「${matchedName}」为平台内置保留名称，请更换其他标识后重试。`
        : "该技能标识为平台内置保留名称，请更换其他标识后重试。";
    }

    // 2. 同名冲突
    if (/\balready exists\b|\bduplicate\b/i.test(raw)) {
      return slugHint
        ? `技能标识「${slugHint}」已存在，请修改标识后重试。`
        : "同名技能已存在，请修改标识后重试。";
    }

    // 3. 描述必填或超过 1024 字符
    if (
      /\bdescription\b/i.test(raw) &&
      /\b(?:required|1024|max|too long|empty|limit|exceed)\b/i.test(raw)
    ) {
      return `技能描述不能为空，且长度不能超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 个字符。`;
    }

    // 4. 技能标识（slug）长度超限
    if (/\b(?:name|slug)\b/i.test(raw) && /\b(?:too long|max\s*64|length)\b/i.test(raw)) {
      return "技能标识长度不能超过 64 个字符。";
    }

    // 5. 技能标识必填
    if (/\b(?:skill\s+name|name|slug)\s+required\b/i.test(raw)) {
      return "请填写技能标识（Slug）。";
    }

    // 6. 技能标识（slug）格式不合法
    if (
      /\b(?:name|slug)\b/i.test(raw) &&
      /\b(?:lowercase|hyphens?|must match|invalid|pattern|format)\b/i.test(raw)
    ) {
      return "技能标识格式不正确：仅支持小写字母、数字和连字符（-），且需以字母或数字开头。";
    }
    if (/\bmust match\b/i.test(raw)) {
      return "输入格式不符合要求，仅支持小写字母、数字和连字符（-）。";
    }

    // 7. 技能正文或辅助文件校验
    if (/\b(?:body|content)\s+required\b/i.test(raw)) {
      return "请填写技能正文或文件内容。";
    }
    if (/\b(?:body|content|file)\b/i.test(raw) && /\b(?:too large|too long|exceed|64\s*kb|limit)\b/i.test(raw)) {
      return "技能正文或文件内容超出大小限制，请精简后重试。";
    }

    // 8. 版本号与适用智能体
    if (/\binvalid version format\b/i.test(raw)) {
      return "版本号格式不正确，应为语义化版本（如 1.0.0）。";
    }
    if (/\bagentIds?\b/i.test(raw) && /\b(?:must|invalid|empty)\b/i.test(raw)) {
      return "适用智能体配置无效，请重新选择后重试。";
    }

    // 9. 只读 / 平台内置保护
    if (/\bread-only\b|\bcannot delete platform skill\b/i.test(raw)) {
      return "该技能为平台内置或只读技能，无法修改或删除。";
    }

    // 10. 兜底英文超长校验
    if (/\btoo long\b|\bmax \d+ chars?\b/i.test(raw)) {
      return "输入内容超出长度限制，请精简后重试。";
    }
  }

  return apiErrorMessage(err, fallback);
}

/**
 * 技能列表主标题 / 其余描述 / 副标题(slug)。
 *
 * 技能描述是写给模型看的触发句(「设计或核验 Claude Code 风格的顾问模式时使用。先核验官方机制，再……」),
 * 整句当标题时每行都是两行同色同字重的长句,282 条叠在一起就是运营说的「很拥挤」(10-09 22:18 截图)。
 * 这里取第一句(到第一个 。；！？ 或英文句点+空格)作短标题,并去掉句尾的「时使用 / 时调用」这类触发套话;
 * 其余部分作为灰色补充行。描述首行没有断句符时整行作标题、rest 为空(调用方单行截断)。
 * 无描述则回退 name。
 */
export function skillDisplayTitle(skill: {
  name: string;
  description?: string | null;
}): { title: string; caption?: string; rest?: string } {
  const lines = (skill.description ?? "").split(/\r?\n/);
  const firstLine = lines[0].trim();
  if (!firstLine) return { title: skill.name };
  const after = lines.slice(1).join(" ").trim();
  const m = /^(.+?)(?:[。；;！!？?]|\.(?=\s|$))\s*(.*)$/.exec(firstLine);
  let title = firstLine;
  let rest = after;
  if (m) {
    // 只去「时使用 / 的时候调用」这类触发套话;「检测工具调用」里的「调用」是正文,不能删(Codex r1)。
    const clause = m[1].replace(/(?:时|的时候)(?:使用|调用)$/, "").trim();
    // 去掉套话后太短(「使用时。」之类)就保留原句,不造出一个两字标题。
    title = clause.length >= 4 ? clause : m[1].trim();
    rest = [m[2].trim(), after].filter(Boolean).join(" ");
  }
  return { title, caption: skill.name, ...(rest ? { rest } : {}) };
}

/**
 * 技能正文里的人话名字:第一个一级标题(`# 顾问模式：参考核验与设计检查`)。
 * 描述是给模型看的触发句(「……时使用」),当标题用会在工作台头部铺满四行(运营 10-09 19:53 截图);
 * 正文的 H1 才是作者写给人看的名字。没有 H1 返回 null,调用方回退描述首行 / slug。
 */
export function skillHeading(body: string | null | undefined): string | null {
  // 当前所在围栏代码块的开栏字符与长度;围栏里的 `# Install dependencies` 是 shell 注释,不是标题(Codex r1/r2)。
  let fence: { ch: string; len: number } | null = null;
  for (const line of (body ?? "").split(/\r?\n/)) {
    if (fence) {
      // 收栏:同一字符、不短于开栏、后面只能有空白。
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    // 反引号围栏的 info 串里不能再有反引号(否则是行内代码)。
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { ch: open[1][0], len: open[1].length };
      continue;
    }
    // ATX 一级标题;收尾 # 必须与正文隔空格:`# C#` 的标题是「C#」,`# ###` 是空标题。
    const m = /^ {0,3}#(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (m) {
      const text = (m[1] ?? "").replace(/(?:^|[ \t]+)#+$/, "").trim();
      return text || null;
    }
  }
  return null;
}

/**
 * 「密钥类」技能：持有 / 轮换 / 同步账号凭据的运维技能，不允许按项目单独启用
 * （项目专属技能一旦把它带进项目会话，就等于把凭据流程交给了项目里的任何人）。
 *
 * 判定口径（2026-09-15 指挥官拍板，前端先按规则判、后端 `sensitive:true` 记为需后端配合）：
 *  - 名称按 `-` / `_` 切段后含 key / secret / token / credential / password / account-pool 任一段
 *    （`account-pool` 是两段连读）；
 *  - 或 tags 含「密钥」「凭据」「secret」「credential」。
 * 改造前这里是三个写死的 slug，市场里新装一个「xxx-key-sync」就漏了。
 */
const SECRET_SEGMENTS = new Set(["key", "keys", "secret", "secrets", "token", "tokens", "credential", "credentials", "password", "passwords"]);
const SECRET_TAGS = new Set(["密钥", "凭据", "secret", "credential", "credentials"]);

export function isSecretSkill(skill: { name: string; tags?: string[] | null }): boolean {
  const segments = skill.name.toLowerCase().split(/[-_]/);
  if (segments.some((s) => SECRET_SEGMENTS.has(s))) return true;
  if (skill.name.toLowerCase().includes("account-pool")) return true;
  return (skill.tags ?? []).some((t) => SECRET_TAGS.has(t.trim().toLowerCase()));
}
