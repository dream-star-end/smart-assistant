// OCV5-1711 Full voice catalog fallback presets and instant bilingual local filter/ranker
// shared by VoicePicker, WorkflowNode, and StudioCreative.

import type {
  StudioAsset,
  StudioVoiceChannel,
  StudioVoiceGender,
  StudioVoiceItem,
} from "../../../lib/studio/types";

/**
 * Legacy defunct MiniMax aliases that no longer exist in MiniMax's system catalog.
 * Kept only for non-destructive UI warning detection — never offered as presets.
 */
export const KNOWN_RETIRED_MINIMAX_VOICES: ReadonlySet<string> = new Set([
  "presenter_male",
  "presenter_female",
  "audiobook_male_1",
  "audiobook_male_2",
  "audiobook_female_1",
  "audiobook_female_2",
]);

/**
 * Verified MiniMax built-in system voices used before `/api/studio/voices` finishes loading
 * or when offline. Matches `FALLBACK_SYSTEM_VOICES` in commercial `minimax/voices.ts`.
 */
export const MINIMAX_FALLBACK_VOICES: readonly StudioVoiceItem[] = [
  {
    id: "Chinese (Mandarin)_News_Anchor",
    name: "新闻女声",
    channel: "minimax",
    source: "system",
    description: ["标准知性女主播声线，专业干练权威，适合新闻播报、硬核科普与资讯解说"],
    language: "zh-CN",
    gender: "female",
    tags: ["播报", "主播", "新闻", "科普", "女声"],
    ready: true,
  },
  {
    id: "Chinese (Mandarin)_Radio_Host",
    name: "电台男主播",
    channel: "minimax",
    source: "system",
    description: ["沉稳磁性男主播声线，咬字清晰专业，适合科普解说、纪录片与品牌宣传"],
    language: "zh-CN",
    gender: "male",
    tags: ["主播", "电台", "磁性", "沉稳", "纪录片", "男声"],
    ready: true,
  },
  {
    id: "Chinese (Mandarin)_Warm_Bestie",
    name: "温暖闺蜜",
    channel: "minimax",
    source: "system",
    description: ["温暖亲切女声，自然柔和富有陪伴感，适合生活故事、种草分享与情感旁白"],
    language: "zh-CN",
    gender: "female",
    tags: ["温暖", "温柔", "闺蜜", "故事", "女声"],
    ready: true,
  },
  {
    id: "female-yujie",
    name: "成熟御姐",
    channel: "minimax",
    source: "system",
    description: ["成熟质感御姐女声，优雅知性有气场，适合品牌广告、高端宣传片与商业解说"],
    language: "zh-CN",
    gender: "female",
    tags: ["御姐", "成熟", "知性", "商业", "女声"],
    ready: true,
  },
  {
    id: "female-chengshu",
    name: "温婉成熟女声",
    channel: "minimax",
    source: "system",
    description: ["温婉沉稳成熟女声，娓娓道来耐听，适合纪录人文、有声书与深度讲解"],
    language: "zh-CN",
    gender: "female",
    tags: ["温婉", "成熟", "纪录片", "有声书", "女声"],
    ready: true,
  },
  {
    id: "female-tianmei",
    name: "甜美女声",
    channel: "minimax",
    source: "system",
    description: ["甜美亲和女声，明朗温柔有感染力，适合生活教程、种草推荐与温馨叙事"],
    language: "zh-CN",
    gender: "female",
    tags: ["甜美", "温柔", "种草", "女声"],
    ready: true,
  },
  {
    id: "female-shaonv",
    name: "灵动少女",
    channel: "minimax",
    source: "system",
    description: ["灵动清脆少女声线，青春活力俏皮，适合社媒种草、轻快短片与年轻化内容"],
    language: "zh-CN",
    gender: "female",
    tags: ["少女", "青春", "灵动", "清脆", "女声"],
    ready: true,
  },
  {
    id: "male-qn-jingying",
    name: "精英青年男声",
    channel: "minimax",
    source: "system",
    description: ["干练理性精英男声，清晰有力量，适合商业大片、产品教程与科技解说"],
    language: "zh-CN",
    gender: "male",
    tags: ["精英", "商务", "干练", "科技", "男声"],
    ready: true,
  },
  {
    id: "male-qn-badao",
    name: "低沉张力男声",
    channel: "minimax",
    source: "system",
    description: ["低沉有张力男声，气场强劲带戏剧感，适合剧情演绎、悬疑与大片预告"],
    language: "zh-CN",
    gender: "male",
    tags: ["低沉", "浑厚", "预告片", "剧情", "男声"],
    ready: true,
  },
  {
    id: "male-qn-daxuesheng",
    name: "阳光青年男声",
    channel: "minimax",
    source: "system",
    description: ["阳光清新青年男声，自然有朝气，适合校园故事、Vlog与轻松解说"],
    language: "zh-CN",
    gender: "male",
    tags: ["阳光", "青年", "清新", "解说", "男声"],
    ready: true,
  },
  {
    id: "male-qn-qingse",
    name: "青涩少年男声",
    channel: "minimax",
    source: "system",
    description: ["自然清澈少年感男声，青涩质朴，适合青春校园与轻快故事"],
    language: "zh-CN",
    gender: "male",
    tags: ["青涩", "少年", "青春", "故事", "男声"],
    ready: true,
  },
];

function mkBuiltin(
  channel: "gemini" | "openai" | "edge",
  id: string,
  name: string,
  desc: string,
  gender: StudioVoiceGender,
  tags: string[],
  language = "multilingual",
): StudioVoiceItem {
  return {
    id,
    name,
    channel,
    source: "builtin",
    description: [desc],
    language,
    gender,
    tags,
    ready: true,
  };
}

/** Official Gemini TTS full 30-voice catalog. */
export const GEMINI_FALLBACK_VOICES: readonly StudioVoiceItem[] = [
  mkBuiltin("gemini", "Kore", "Kore · 坚定清晰女声", "成熟清晰女声，吐字果断有信服力，适合科技发布、商业解说与纪录片主旁白", "female", ["firm", "clear", "女声", "清晰", "科普", "商业", "纪录片"]),
  mkBuiltin("gemini", "Puck", "Puck · 轻快活力男声", "明亮阳光活力男声，节奏轻盈有感染力，适合数码测评、Vlog 与双人播客", "male", ["upbeat", "energetic", "活泼", "阳光", "播客", "测评", "男声"]),
  mkBuiltin("gemini", "Charon", "Charon · 沉稳播报男声", "沉稳理性男声，播音腔克制专业，适合深度科普、纪录片、新闻资讯与课程讲解", "male", ["informative", "steady", "documentary", "科普", "纪录片", "播报", "沉稳", "男声"]),
  mkBuiltin("gemini", "Aoede", "Aoede · 温润舒展女声", "温暖松弛女声，亲和自然带旋律感，适合人文故事、生活方式与治愈短片", "female", ["breezy", "warm", "温暖", "温婉", "女声", "故事", "治愈"]),
  mkBuiltin("gemini", "Fenrir", "Fenrir · 浑厚张力男声", "浑厚有张力的男声，情绪爆发力强，适合纪录大片、游戏预告与悬疑高潮", "male", ["excitable", "deep", "浑厚", "磁性", "纪录片", "预告片", "男声"]),
  mkBuiltin("gemini", "Orus", "Orus · 干练权威男声", "稳重果断干练男声，权威扎实，适合企业宣传片、硬核工程科普与历史叙事", "male", ["firm", "authoritative", "干练", "沉稳", "商业", "权威", "男声"]),
  mkBuiltin("gemini", "Zephyr", "Zephyr · 明亮清脆女声", "明亮通透清脆女声，辨识度高，适合资讯快讯、产品导览与教育微课", "female", ["bright", "crisp", "明亮", "清脆", "女主播", "快讯", "女声"]),
  mkBuiltin("gemini", "Leda", "Leda · 青春灵动女声", "青春轻盈少女声线，语感活泼俏皮，适合校园剧情、美妆种草与短视频", "female", ["youthful", "lively", "少女", "青春", "种草", "灵动", "女声"]),
  mkBuiltin("gemini", "Erinome", "Erinome · 纯净清晰女声", "纯净均衡柔和女声，字正腔圆耐听，适合长篇知识播报、有声读物与医疗科普", "female", ["clear", "audiobook", "清晰", "有声书", "知识", "女声"]),
  mkBuiltin("gemini", "Callirrhoe", "Callirrhoe · 随和自然女声", "轻松随和自然女声，对话感舒适，适合日常聊天、播客对谈与轻松生活内容", "female", ["easy-going", "casual", "随和", "自然", "播客", "女声"]),
  mkBuiltin("gemini", "Autonoe", "Autonoe · 爽朗明快女声", "爽朗明快知性女声，节奏干净利落，适合品牌介绍、产品讲解与职场叙事", "female", ["bright", "articulate", "明快", "知性", "讲解", "女声"]),
  mkBuiltin("gemini", "Enceladus", "Enceladus · 气声低语男声", "柔和带气声的亲密男声，氛围感强，适合深夜电台、悬疑旁白与抒情独白", "male", ["breathy", "intimate", "气声", "低语", "电台", "抒情", "男声"]),
  mkBuiltin("gemini", "Iapetus", "Iapetus · 清晰直率男声", "清晰干净直率男声，逻辑节奏分明，适合教程演示、技术解说与产品评测", "male", ["clear", "direct", "清晰", "教程", "科技", "男声"]),
  mkBuiltin("gemini", "Umbriel", "Umbriel · 淡定从容男声", "淡定从容低压力男声，娓娓道来，适合慢节奏纪录片、随笔散文与播客聊天", "male", ["calm", "relaxed", "从容", "淡定", "纪录片", "舒缓", "男声"]),
  mkBuiltin("gemini", "Algieba", "Algieba · 丝滑磁性男声", "丝滑圆润磁性男声，质感优雅，适合高端广告、电影感旁白与电台节目", "male", ["smooth", "magnetic", "磁性", "丝滑", "广告", "电台", "男声"]),
  mkBuiltin("gemini", "Despina", "Despina · 柔顺优雅女声", "柔顺流畅优雅女声，声线精致，适合高端品牌宣传、艺术展览导览与温婉解说", "female", ["smooth", "elegant", "优雅", "柔顺", "温婉", "御姐", "品牌", "女声"]),
  mkBuiltin("gemini", "Algenib", "Algenib · 沙哑沧桑男声", "低沉沙哑带颗粒感的沧桑男声，极富故事感，适合历史纪录、硬汉角色与电影预告", "male", ["gravelly", "deep", "沙哑", "沧桑", "低沉", "历史", "预告片", "男声"]),
  mkBuiltin("gemini", "Rasalgethi", "Rasalgethi · 博学解说男声", "博学稳重男声，条理清晰，适合学术科普、百科讲解与行业深度报告", "male", ["informative", "scholarly", "科普", "解说", "专业", "男声"]),
  mkBuiltin("gemini", "Laomedeia", "Laomedeia · 热情洋溢女声", "热情欢快有朝气的女声，适合活动宣发、种草推荐、短视频口播与儿童亲子内容", "female", ["upbeat", "cheerful", "热情", "活力", "儿童", "亲子", "女声"]),
  mkBuiltin("gemini", "Achernar", "Achernar · 轻柔舒缓女声", "轻柔细腻舒缓女声，温柔抚慰，适合冥想助眠、情感治愈、绘本故事与温情片尾", "female", ["soft", "soothing", "温柔", "温婉", "轻柔", "治愈", "绘本", "儿童", "女声"]),
  mkBuiltin("gemini", "Alnilam", "Alnilam · 笃定有力男声", "笃定沉着有力男声，掷地有声，适合战略发布、宣言旁白与严肃专题报道", "male", ["firm", "strong", "坚定", "权威", "专题", "男声"]),
  mkBuiltin("gemini", "Schedar", "Schedar · 平稳均衡男声", "平稳克制均衡男声，不急不躁，适合长视频解说、有声书朗读与工具使用说明", "male", ["even", "balanced", "平稳", "有声书", "说明", "男声"]),
  mkBuiltin("gemini", "Gacrux", "Gacrux · 成熟知性女声", "成熟知性大气女声，阅历感强，适合商业访谈、财经解读、纪录片与高端品牌大片", "female", ["mature", "intellectual", "documentary", "成熟", "知性", "御姐", "纪录片", "女声"]),
  mkBuiltin("gemini", "Pulcherrima", "Pulcherrima · 进取干练女声", "积极前卫干练女声，节奏明快有冲击力，适合新品发布、创意快闪与商业推销", "female", ["forward", "dynamic", "干练", "前卫", "发布", "女声"]),
  mkBuiltin("gemini", "Achird", "Achird · 亲和友善男声", "亲切友善邻家男声，真诚自然，适合客户引导、科普搭档、生活分享与教育视频", "male", ["friendly", "warm", "亲切", "友善", "自然", "男声"]),
  mkBuiltin("gemini", "Zubenelgenubi", "Zubenelgenubi · 轻松口语男声", "轻松自然口语化男声，像朋友聊天，适合播客对谈、日常 Vlog 与轻松评论", "male", ["casual", "conversational", "口语", "轻松", "播客", "男声"]),
  mkBuiltin("gemini", "Vindemiatrix", "Vindemiatrix · 温婉柔和女声", "温婉细腻柔和女声，温暖克制，适合人文故事、诗歌朗诵、历史叙述与纪录情感片", "female", ["gentle", "warm", "温婉", "温柔", "纪录片", "人文", "女声"]),
  mkBuiltin("gemini", "Sadachbia", "Sadachbia · 生动活泼男声", "生动活泼富有表现力的男声，适合娱乐解说、动画角色、儿童趣味科普与互动播客", "male", ["lively", "expressive", "animation", "生动", "活泼", "儿童", "动画", "男声"]),
  mkBuiltin("gemini", "Sadaltager", "Sadaltager · 睿智博学男声", "睿智博学沉静男声，像资深教授，适合科学纪录片、公开课与深度解析", "male", ["knowledgeable", "wise", "博学", "科普", "纪录片", "沉稳", "男声"]),
  mkBuiltin("gemini", "Sulafat", "Sulafat · 温暖治愈女声", "温暖饱满治愈女声，亲和感极佳，适合温情品牌片、家庭生活、情感故事与晚安电台", "female", ["warm", "comforting", "温暖", "治愈", "亲切", "电台", "女声"]),
];

/** Official OpenAI `gpt-4o-mini-tts` full 13-voice catalog. */
export const OPENAI_FALLBACK_VOICES: readonly StudioVoiceItem[] = [
  mkBuiltin("openai", "coral", "Coral · 温暖友好女声", "温暖友好亲切女声，能量感适中，适合生活方式、客户引导、温暖品牌故事与对话", "female", ["warm", "friendly", "温暖", "亲切", "故事", "女声"]),
  mkBuiltin("openai", "marin", "Marin · 高自然度现代女声（推荐）", "OpenAI 新一代官方推荐女声，高自然度、细节丰富，适合英文/双语产品发布与高品质旁白", "female", ["recommended", "natural", "english", "bilingual", "女声", "英文", "双语", "科技"]),
  mkBuiltin("openai", "cedar", "Cedar · 高自然度沉稳男声（推荐）", "OpenAI 新一代官方推荐男声，质感真实沉稳克制，适合科技纪录片、教程与英文商业路演", "male", ["recommended", "natural", "steady", "english", "男声", "沉稳", "英文", "纪录片"]),
  mkBuiltin("openai", "nova", "Nova · 明亮活力女声", "明亮清晰有活力的女声，节奏轻快有朝气，适合社媒短视频、营销种草与产品开场引导", "female", ["bright", "energetic", "明亮", "活力", "女声", "种草"]),
  mkBuiltin("openai", "onyx", "Onyx · 低沉浑厚权威男声", "低沉浑厚有共鸣感的男声，权威感强，适合电影预告片、品牌大片定调与严肃旁白", "male", ["deep", "authoritative", "低沉", "浑厚", "磁性", "男声", "预告片"]),
  mkBuiltin("openai", "sage", "Sage · 柔和理性知性女声", "柔和理性知性声线，温和有条理，适合知识科普、概念拆解、纪录解说与舒缓叙事", "female", ["calm", "thoughtful", "理性", "科普", "温婉", "柔和", "知性", "女声"]),
  mkBuiltin("openai", "alloy", "Alloy · 中性平衡百搭声线", "中性平衡清晰的通用声线，稳健百搭，适合产品说明文、工具导览与多角色基准旁白", "neutral", ["neutral", "balanced", "中性", "通用", "平衡", "说明"]),
  mkBuiltin("openai", "ash", "Ash · 清晰磁性男声", "清晰略带质感与表现力的男声，语调自然有说服力，适合科技解读、深度访谈与品牌故事", "male", ["clear", "expressive", "磁性", "清晰", "男声", "科技"]),
  mkBuiltin("openai", "ballad", "Ballad · 温润叙事男声", "温润富有抒情旋律感的叙事声线，适合有声书、文学故事、纪录人文与感性独白", "male", ["melodic", "storytelling", "叙事", "有声书", "抒情", "故事", "男声"]),
  mkBuiltin("openai", "echo", "Echo · 沉静温和男声", "沉静温和圆润男声，咬字平稳耐听，适合知识讲解、播客旁白与长篇叙事", "male", ["warm", "calm", "温和", "沉静", "男声", "讲解"]),
  mkBuiltin("openai", "fable", "Fable · 英伦戏剧表现力声线", "富有表现力与叙事张力的英式质感声线，适合故事演绎、儿童绘本、角色配音与创意广告", "neutral", ["expressive", "british", "英式", "英伦", "故事", "戏剧", "儿童", "有声书"]),
  mkBuiltin("openai", "shimmer", "Shimmer · 柔亮清澈女声", "柔亮清澈轻盈女声，温暖治愈有光泽感，适合生活方式、美妆护肤与抒情解说", "female", ["soft", "bright", "清澈", "温柔", "女声", "治愈"]),
  mkBuiltin("openai", "verse", "Verse · 灵动多变主持男声", "灵动多变、情绪跟随极强的表演声线，适合强情绪台词、广告配音与播客主持", "male", ["versatile", "expressive", "灵动", "表演", "主播", "主持", "男声"]),
];

/** Supported Microsoft Edge neural voices. */
export const EDGE_FALLBACK_VOICES: readonly StudioVoiceItem[] = [
  mkBuiltin("edge", "zh-CN-XiaoxiaoNeural", "晓晓 · 中文温暖女声", "免费微软 Edge 神经语音，普通话清晰自然温暖女声，适合基础中文说明与播报", "female", ["edge", "free", "中文", "女声", "温暖", "播报"], "zh-CN"),
  mkBuiltin("edge", "zh-CN-YunxiNeural", "云希 · 中文阳光男声", "免费微软 Edge 神经语音，普通话阳光清晰青年男声，适合基础中文讲解与播报", "male", ["edge", "free", "中文", "男声", "阳光", "讲解"], "zh-CN"),
  mkBuiltin("edge", "en-US-JennyNeural", "Jenny · 美式英语女声", "免费微软 Edge 神经语音，自然美式英语女声，适合基础英文说明文朗读", "female", ["edge", "free", "english", "英文", "美式", "女声"], "en-US"),
];

export const FALLBACK_VOICES_BY_CHANNEL: Record<StudioVoiceChannel, readonly StudioVoiceItem[]> = {
  minimax: MINIMAX_FALLBACK_VOICES,
  gemini: GEMINI_FALLBACK_VOICES,
  openai: OPENAI_FALLBACK_VOICES,
  edge: EDGE_FALLBACK_VOICES,
};

const GEMINI_ID_SET = new Set(GEMINI_FALLBACK_VOICES.map((v) => v.id.toLowerCase()));
const OPENAI_ID_SET = new Set(OPENAI_FALLBACK_VOICES.map((v) => v.id.toLowerCase()));
const EDGE_ID_SET = new Set(EDGE_FALLBACK_VOICES.map((v) => v.id.toLowerCase()));

export function normalizeVoiceChannel(raw: string | undefined | null): StudioVoiceChannel {
  const c = (raw ?? "").trim().toLowerCase();
  if (c === "gemini" || c === "openai" || c === "edge" || c === "minimax") return c;
  return "minimax";
}

/**
 * Returns whether `voiceId` can plausibly belong to `channel`.
 * Used when switching TTS channel so a previous channel's voice ID (e.g. Gemini `Kore`)
 * is not left stranded on MiniMax or OpenAI.
 */
export function isVoiceCompatibleWithChannel(voiceId: string, channel: StudioVoiceChannel): boolean {
  const trimmed = voiceId.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (channel === "gemini") return GEMINI_ID_SET.has(lower);
  if (channel === "openai") return OPENAI_ID_SET.has(lower);
  if (channel === "edge") return EDGE_ID_SET.has(lower);
  if (KNOWN_RETIRED_MINIMAX_VOICES.has(trimmed)) return false;
  if (GEMINI_ID_SET.has(lower) || OPENAI_ID_SET.has(lower) || EDGE_ID_SET.has(lower)) return false;
  return true;
}

const LOCAL_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["女主播", "主播", "播音", "新闻", "资讯", "播报", "主持", "电台", "news", "anchor", "radio", "host", "announcer"],
  ["纪录片", "纪录", "科普", "解说", "讲解", "教程", "百科", "documentary", "informative", "educational", "science", "tutorial", "knowledgeable"],
  ["沉稳", "稳重", "低沉", "浑厚", "磁性", "权威", "坚定", "deep", "steady", "magnetic", "authoritative", "firm", "smooth", "calm"],
  ["御姐", "知性", "优雅", "成熟", "大气", "高端", "广告", "mature", "intellectual", "elegant", "luxury", "brand", "yujie"],
  ["少女", "甜美", "可爱", "青春", "活泼", "灵动", "清脆", "俏皮", "种草", "youthful", "sweet", "bright", "lively", "upbeat", "crisp", "girl", "shaonv", "tianmei"],
  ["温暖", "温柔", "亲切", "治愈", "温婉", "闺蜜", "柔和", "舒缓", "轻柔", "warm", "gentle", "soft", "friendly", "soothing", "breezy", "comforting", "bestie"],
  ["儿童", "小孩", "萌娃", "童声", "卡通", "动画", "绘本", "child", "kid", "boy", "cartoon", "animation", "cute"],
  ["英式", "英伦", "英国", "british", "uk", "en-gb"],
  ["美式", "美国", "american", "en-us"],
  ["英文", "英语", "双语", "english", "bilingual"],
  ["粤语", "广东话", "cantonese", "zh-hk"],
  ["男声", "男性", "男生", "男主播", "青年", "少年", "大叔", "绅士", "male", "man", "gentleman"],
  ["女声", "女性", "女生", "女主播", "小姐姐", "female", "woman", "lady"],
  ["有声书", "故事", "旁白", "叙事", "剧情", "预告片", "audiobook", "story", "storytelling", "narrative", "trailer"],
  ["自定义", "复刻", "克隆", "设计", "我的", "项目", "owned", "custom", "clone"],
];

const LOCAL_SYNONYM_MAP = new Map<string, readonly string[]>();
for (const grp of LOCAL_SYNONYM_GROUPS) {
  for (const t of grp) {
    const k = t.toLowerCase();
    const prev = LOCAL_SYNONYM_MAP.get(k);
    LOCAL_SYNONYM_MAP.set(k, prev ? [...new Set([...prev, ...grp.map((x) => x.toLowerCase())])] : grp.map((x) => x.toLowerCase()));
  }
}

const KNOWN_CJK_KEYS = [...new Set(
  LOCAL_SYNONYM_GROUPS.flat().filter((t) => /[\u4e00-\u9fff]/.test(t)),
)].sort((a, b) => b.length - a.length);

function detectLocalGenderIntent(q: string): StudioVoiceGender | null {
  const wantFemale =
    /(女声|女性|女生|女孩|女主播|女主持|少女|御姐|闺蜜|姐姐|小姐姐)/.test(q) ||
    /\b(female|woman|girl|lady)\b/.test(q);
  const wantMale =
    /(男声|男性|男生|男孩|男主播|男主持|少年|大叔|绅士|哥哥)/.test(q) ||
    /\b(male|man|boy|gentleman)\b/.test(q);
  if (wantFemale && !wantMale) return "female";
  if (wantMale && !wantFemale) return "male";
  return null;
}

/**
 * Instant 0ms client-side bilingual voice filter & ranker so search responds immediately
 * while the debounced backend semantic search (`GET /api/studio/voices?q=...`) is in flight
 * or when offline.
 */
export function filterVoicesLocally(
  voices: readonly StudioVoiceItem[],
  rawQuery: string,
): StudioVoiceItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...voices];

  const exactSet = new Set<string>();
  for (const m of q.matchAll(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g)) {
    const tok = m[0];
    if (tok.length >= 2) exactSet.add(tok);
    if (tok.includes("_") || tok.includes("-")) {
      for (const sub of tok.split(/[-_]+/)) {
        if (sub.length >= 2) exactSet.add(sub);
      }
    }
  }
  for (const term of KNOWN_CJK_KEYS) {
    if (q.includes(term)) exactSet.add(term);
  }
  for (const m of q.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) {
      exactSet.add(run);
    } else {
      if (run.length <= 6) exactSet.add(run);
      for (let i = 0; i < run.length - 1; i++) {
        exactSet.add(run.slice(i, i + 2));
      }
    }
  }

  const expandedSet = new Set<string>();
  for (const t of exactSet) {
    const syns = LOCAL_SYNONYM_MAP.get(t);
    if (syns) {
      for (const s of syns) {
        if (!exactSet.has(s)) expandedSet.add(s);
      }
    }
  }

  const genderIntent = detectLocalGenderIntent(q);
  const scored: Array<{ item: StudioVoiceItem; score: number }> = [];

  for (const item of voices) {
    const idLower = item.id.toLowerCase();
    const nameLower = item.name.toLowerCase();
    const descLower = item.description.join(" ").toLowerCase();
    const tagsLower = (item.tags ?? []).join(" ").toLowerCase();
    const hay = `${idLower} ${nameLower} ${descLower} ${tagsLower} ${item.language ?? ""} ${item.gender ?? ""}`.toLowerCase();

    let score = 0;
    if (idLower === q) score += 120;
    else if (idLower.includes(q)) score += 65;
    if (nameLower.includes(q)) score += 60;
    if (descLower.includes(q)) score += 35;

    for (const term of exactSet) {
      if (nameLower.includes(term) || idLower.includes(term)) score += 18;
      else if (tagsLower.includes(term)) score += 14;
      else if (hay.includes(term)) score += 9;
    }
    for (const syn of expandedSet) {
      if (hay.includes(syn)) score += 3;
    }

    if (genderIntent && item.gender) {
      if (item.gender === genderIntent) score += 14;
      else if (item.gender !== "neutral") score -= 24;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}

export function mergeChannelVoices(
  channel: StudioVoiceChannel,
  remoteAll: readonly StudioVoiceItem[] | null,
  assets?: readonly StudioAsset[],
): StudioVoiceItem[] {
  const base = remoteAll
    ? remoteAll.filter((v) => v.channel === channel)
    : [...FALLBACK_VOICES_BY_CHANNEL[channel]];
  const effective = base.length > 0 ? base : [...FALLBACK_VOICES_BY_CHANNEL[channel]];

  if (channel !== "minimax" || !assets?.length) {
    return effective;
  }

  const seen = new Set(effective.map((v) => v.id));
  const projectVoices: StudioVoiceItem[] = [];
  for (const a of assets) {
    if (a.kind === "voice" && a.voiceId && !seen.has(a.voiceId)) {
      seen.add(a.voiceId);
      projectVoices.push({
        id: a.voiceId,
        name: a.name || a.voiceId,
        channel: "minimax",
        source: "owned",
        description: [a.descriptor?.trim() || "当前项目复刻/设计音色"],
        language: "multilingual",
        tags: ["minimax", "owned", "custom", "项目", "自定义"],
        ready: true,
      });
    }
  }
  return projectVoices.length > 0 ? [...projectVoices, ...effective] : effective;
}
