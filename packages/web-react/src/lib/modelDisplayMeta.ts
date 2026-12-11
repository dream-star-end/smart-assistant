import { type ModelFamilyKind, detectModelFamily } from "../components/ui/ModelFamilyIcons";

export type ModelDisplayTag = {
  label: string;
  tone: "info" | "accent" | "neutral";
};

export type ParsedModelDisplay = {
  raw: string;
  cleanName: string;
  tags: ModelDisplayTag[];
};

const TRAILING_PAREN_RE = /\s*(?:\(([^()]+)\)|（([^（）]+)）)\s*$/;
const TRAILING_MODE_WORD_RE = /\s+(远端|编排)\s*$/;

/**
 * 清洗模型展示名中的高频冗余平台后缀（如 `(Antigravity)`）与末尾渠道/模式字样，
 * 提炼为干净主名 + 轻巧微标签；原始全名保留于 `raw` 供 `title` 与 `sr-only` 兼容检索。
 */
export function parseModelDisplayMeta(
  rawLabel: string,
  modelId?: string,
  familyHint?: ModelFamilyKind,
): ParsedModelDisplay {
  const raw = rawLabel;
  let text = rawLabel.trim();
  const tags: ModelDisplayTag[] = [];
  const seen = new Set<string>();
  const pushTag = (label: string, tone: ModelDisplayTag["tone"]) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    tags.push({ label, tone });
  };

  for (let i = 0; i < 3; i += 1) {
    const paren = TRAILING_PAREN_RE.exec(text);
    if (paren) {
      const inner = (paren[1] ?? paren[2] ?? "").trim();
      const candidate = text.slice(0, paren.index).trim();
      if (!candidate) break;
      text = candidate;
      const lower = inner.toLowerCase();
      if (lower === "antigravity" || lower === "pi") {
        // 平台默认通道刷屏后缀直接静默清洗，不再重复渲染徽章
      } else if (lower === "remote" || inner === "远端") {
        pushTag("远端", "info");
      } else if (lower === "orchestrator" || inner === "编排") {
        pushTag("编排", "accent");
      } else {
        pushTag(inner, "neutral");
      }
      continue;
    }
    const modeWord = TRAILING_MODE_WORD_RE.exec(text);
    if (modeWord) {
      const candidate = text.slice(0, modeWord.index).trim();
      if (!candidate) break;
      text = candidate;
      if (modeWord[1] === "远端") pushTag("远端", "info");
      else if (modeWord[1] === "编排") pushTag("编排", "accent");
      continue;
    }
    break;
  }

  const family = familyHint ?? detectModelFamily(`${modelId ?? ""} ${rawLabel}`);
  if (family === "orchestrator") {
    pushTag("编排", "accent");
  }

  return {
    raw,
    cleanName: text || rawLabel,
    tags,
  };
}
