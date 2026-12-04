import { MAIN_AGENT, PRESET_STARTERS, type Agent } from "./agents";

export type StarterCategoryIcon =
  | "code"
  | "search"
  | "file"
  | "globe"
  | "layers"
  | "sparkles"
  | "compass"
  | "target";

export type StarterTemplate = {
  id: string;
  /** 可直接执行的结构化提示词，含 1 处 `[占位符]` 供自动选中替换 */
  prompt: string;
  /** 抽屉右侧 2–4 字短标签，如 "排障修复" / "架构理解" / "代码审计" */
  tag: string;
};

export type StarterCategory = {
  id: string;
  /** 胶囊主标题，如 "代码与排障" */
  label: string;
  /** 移动端 2×2 卡片副标题，8–12 字，如 "查根因 · 重构 · 补测" */
  mobileHint: string;
  icon: StarterCategoryIcon;
  templates: readonly StarterTemplate[];
};

export type NewSessionStarterModel =
  | {
      mode: "categories";
      /** 问候语下方克制副标题，如 "工程 · 科研 · 深度交付，随时直达" */
      subtitle: string;
      categories: readonly StarterCategory[];
    }
  | {
      mode: "custom";
      subtitle: string;
      starters: readonly string[];
    };

type RawTpl = readonly [id: string, tag: string, prompt: string];
type RawCat = readonly [
  id: string,
  label: string,
  mobileHint: string,
  icon: StarterCategoryIcon,
  templates: readonly RawTpl[],
];

const MAIN_SUBTITLE = "工程 · 科研 · 深度交付，随时直达";
const GENERAL_SUBTITLE = "任务拆解 · 调研 · 文档 · 交付";
const CUSTOM_FALLBACK_SUBTITLE = "选择常用任务快速开始，或直接输入需求";

const T_CODE_DEBUG: RawTpl = [
  "code-debug",
  "排障修复",
  "定位并修复 [报错日志或接口路径] 的根因，给出最小改动方案并补单测验证。",
];
const T_CODE_ARCH: RawTpl = [
  "code-arch",
  "架构理解",
  "梳理 [仓库或模块路径] 的核心架构、数据流与改造切入点。",
];
const T_CODE_AUDIT: RawTpl = [
  "code-audit",
  "代码审计",
  "审查 [分支 / PR / 文件] 中的并发隐患、边界漏洞与回归风险。",
];
const T_RESEARCH_SURVEY: RawTpl = [
  "research-survey",
  "文献综述",
  "检索 [研究主题或技术方向] 近两年关键文献，输出带溯源引用的综述提纲。",
];
const T_RESEARCH_PAPER: RawTpl = [
  "research-paper",
  "论文拆解",
  "精读并拆解 [论文标题 / PDF / 链接] 的核心方法、实验结论与局限性。",
];
const T_RESEARCH_COMPARE: RawTpl = [
  "research-compare",
  "方案对比",
  "对比 [方案 A 与方案 B] 的技术路线、成本与适用边界，给出选型建议。",
];
const T_DOC_DOCX: RawTpl = [
  "doc-docx",
  "文档成稿",
  "基于 [背景材料或要点] 生成一份结构清晰的汇报文档，导出为可下载 DOCX。",
];
const T_DOC_EXCEL: RawTpl = [
  "doc-excel",
  "表格分析",
  "将 [零散数据或记录] 整理为带汇总公式与图表的规范 Excel 表格。",
];
const T_DOC_PPT: RawTpl = [
  "doc-ppt",
  "演示大纲",
  "围绕 [汇报主题与受众] 设计一份 10 页演示 PPT 大纲与核心论点。",
];

const MAIN_RAW: readonly RawCat[] = [
  ["code", "代码与排障", "查根因 · 重构 · 补测", "code", [T_CODE_DEBUG, T_CODE_ARCH, T_CODE_AUDIT]],
  ["research", "文献与调研", "联网溯源 · 论文拆解", "search", [T_RESEARCH_SURVEY, T_RESEARCH_PAPER, T_RESEARCH_COMPARE]],
  ["doc", "文档与汇报", "Word · PPT · 表格", "file", [T_DOC_DOCX, T_DOC_EXCEL, T_DOC_PPT]],
  [
    "site",
    "建站与原型",
    "公网站点 · 交互原型",
    "globe",
    [
      ["site-publish", "公网建站", "设计并发布一个 [网站主题或工具用途] 的可分享公网交互站点。"],
      ["site-proto", "交互原型", "为 [产品功能或页面] 构建一套可交互前端原型，兼顾桌面与移动端体验。"],
      ["site-dashboard", "数据看板", "把 [数据或流程] 做成带筛选与可视化的在线看板页面。"],
    ],
  ],
];

const CODING_RAW: readonly RawCat[] = [
  [
    "coding-debug",
    "排障修复",
    "复现 · 定位 · 最小修复",
    "target",
    [
      T_CODE_DEBUG,
      ["coding-perf", "性能排障", "分析 [接口或页面路径] 的性能瓶颈并给出优化方案。"],
      ["coding-reg", "回归排查", "排查 [变更或模块] 引入的回归问题并补齐边界保护。"],
    ],
  ],
  [
    "coding-arch",
    "架构梳理",
    "读仓 · 数据流 · 改造点",
    "layers",
    [
      T_CODE_ARCH,
      ["coding-ref", "安全重构", "为 [核心模块] 设计分步重构方案，保持外部接口兼容。"],
      ["coding-api", "接口设计", "设计 [业务模块] 的类型契约、错误码与边界约束。"],
    ],
  ],
  [
    "coding-qa",
    "单测与审查",
    "补测 · 并发 · 安全审计",
    "code",
    [
      T_CODE_AUDIT,
      ["coding-unit", "补齐单测", "为 [函数或组件] 补齐覆盖主路径与异常边界的单测。"],
      ["coding-flaky", "治脆修复", "诊断 [偶发失败用例] 原因并改为确定性断言。"],
    ],
  ],
];

const RESEARCH_RAW: readonly RawCat[] = [
  [
    "research-search",
    "文献检索",
    "近两年脉络 · 溯源引用",
    "search",
    [
      T_RESEARCH_SURVEY,
      T_RESEARCH_COMPARE,
      ["research-gap", "空白识别", "基于 [领域关键词] 梳理现有局限与可切入的创新空白。"],
    ],
  ],
  [
    "research-read",
    "论文精读",
    "方法拆解 · 结论 · 局限",
    "file",
    [
      T_RESEARCH_PAPER,
      ["research-repro", "复现清单", "提取 [目标论文] 关键超参、数据依赖与复现检查清单。"],
      ["research-hypo", "实验设计", "将 [研究问题] 拆为可验证假设、基线与消融方案。"],
    ],
  ],
  [
    "research-write",
    "写作润色",
    "逻辑 · 学术表达 · 审稿",
    "sparkles",
    [
      ["research-polish", "学术润色", "按顶会风格润色 [段落或摘要]，提升论证严密性与清晰度。"],
      ["research-err", "误差分析", "分析 [实验结果或失败案例] 误差来源并给改进方向。"],
      ["research-rebuttal", "审稿回复", "针对 [审稿意见] 起草有理有据、礼貌克制的回复要点。"],
    ],
  ],
];

const OFFICE_RAW: readonly RawCat[] = [
  [
    "office-doc",
    "汇报文档",
    "周报 · 方案 · DOCX",
    "file",
    [
      T_DOC_DOCX,
      ["office-weekly", "周报成稿", "把 [本周进展与下周计划] 整理为可下载周报 DOCX。"],
      ["office-exec", "高层摘要", "把 [长文档或复盘材料] 提炼为一页纸决策摘要。"],
    ],
  ],
  [
    "office-sheet-ppt",
    "表格与 PPT",
    "汇总公式 · 演示大纲",
    "layers",
    [
      T_DOC_EXCEL,
      T_DOC_PPT,
      ["office-diff", "数据核对", "对比 [两份台账或报价] 输出差异明细与汇总统计。"],
    ],
  ],
  [
    "office-minutes",
    "会议纪要",
    "结论 · 行动项 · 责任人",
    "compass",
    [
      ["office-action", "纪要待办", "根据 [会议记录] 整理结论、待办、责任人与截止时间。"],
      ["office-sync", "会后同步", "基于 [会议决议] 起草简洁专业的会后同步纪要。"],
      ["office-agenda", "议程规划", "围绕 [会议目标] 设计高效议程与会前准备项。"],
    ],
  ],
];

const PRESET_CONFIG: Record<string, { subtitle: string; raw: readonly RawCat[] }> = {
  main: { subtitle: MAIN_SUBTITLE, raw: MAIN_RAW },
  "coding-assistant": { subtitle: "读仓 · 定位 · 改码 · 跑测闭环", raw: CODING_RAW },
  "research-assistant": { subtitle: "检索 · 溯源 · 精读 · 论证交付", raw: RESEARCH_RAW },
  "office-assistant": { subtitle: "周报 · 方案 · 表格 · 纪要直出", raw: OFFICE_RAW },
  "general-assistant": { subtitle: GENERAL_SUBTITLE, raw: MAIN_RAW },
};

function materializeCategories(raw: readonly RawCat[]): readonly StarterCategory[] {
  return raw.map(([id, label, mobileHint, icon, templates]) => ({
    id,
    label,
    mobileHint,
    icon,
    templates: templates.map(([tid, tag, prompt]) => ({ id: tid, tag, prompt })),
  }));
}

const PLACEHOLDER_RE = /\[[^\[\]\n]{2,40}\]/g;

/**
 * Locate the first `[placeholder]` span (2–40 chars, single-line, excluding
 * markdown checkboxes `[ ]` and single-char `[x]`). Returns `[start, end]`
 * inclusive of brackets so typing/pasting replaces the entire token in one go.
 */
export function findStarterPlaceholderRange(text: string): readonly [number, number] | null {
  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    const inner = match[0].slice(1, -1);
    if (inner.trim().length >= 2) {
      return [match.index, match.index + match[0].length];
    }
  }
  return null;
}

function normalizeStarters(starters?: readonly string[]): string[] {
  if (!starters || starters.length === 0) return [];
  return starters.map((item) => item.trim()).filter(Boolean);
}

function sameStarterList(a: readonly string[], b?: readonly string[]): boolean {
  if (!b || a.length !== b.length) return false;
  return a.every((item, idx) => item === b[idx]?.trim());
}

function defaultStartersForAgentId(agentId: string): readonly string[] | undefined {
  if (agentId === MAIN_AGENT.id) return MAIN_AGENT.starters;
  return PRESET_STARTERS[agentId];
}

export function resolveNewSessionStarters(
  agent: Pick<Agent, "id" | "name" | "description" | "starters">,
): NewSessionStarterModel {
  const cleanStarters = normalizeStarters(agent.starters);
  const preset = PRESET_CONFIG[agent.id];

  if (preset) {
    const defaultStarters = defaultStartersForAgentId(agent.id);
    if (cleanStarters.length === 0 || sameStarterList(cleanStarters, defaultStarters)) {
      return {
        mode: "categories",
        subtitle: preset.subtitle,
        categories: materializeCategories(preset.raw),
      };
    }
    return {
      mode: "custom",
      subtitle: preset.subtitle,
      starters: cleanStarters,
    };
  }

  const descSubtitle = agent.description?.trim();
  if (cleanStarters.length > 0) {
    return {
      mode: "custom",
      subtitle: descSubtitle || CUSTOM_FALLBACK_SUBTITLE,
      starters: cleanStarters,
    };
  }

  return {
    mode: "categories",
    subtitle: descSubtitle || GENERAL_SUBTITLE,
    categories: materializeCategories(MAIN_RAW),
  };
}
