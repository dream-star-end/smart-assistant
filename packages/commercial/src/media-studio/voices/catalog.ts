import type { OwnedVoice, SystemVoice } from '../../minimax/voices.js'

export type StudioVoiceChannel = 'minimax' | 'gemini' | 'openai' | 'edge'
export type StudioVoiceChannelFilter = StudioVoiceChannel | 'all'
export type StudioVoiceSource = 'system' | 'owned' | 'builtin'
export type StudioVoiceGender = 'female' | 'male' | 'neutral'

export interface StudioVoiceItem {
  id: string
  name: string
  channel: StudioVoiceChannel
  source: StudioVoiceSource
  description: string[]
  language?: string
  gender?: StudioVoiceGender
  tags?: string[]
  ready: boolean
  score?: number
}

export interface StudioVoicesResponse {
  voices: StudioVoiceItem[]
  total: number
  mode: 'semantic' | 'lexical' | 'list'
  channels: Record<StudioVoiceChannel, { ready: boolean; count: number }>
}

export const STUDIO_VOICE_CHANNELS: readonly StudioVoiceChannel[] = [
  'minimax',
  'gemini',
  'openai',
  'edge',
] as const

/**
 * Official Gemini TTS voice catalog (all 30 voices).
 * Shared single source of truth across creativeContract, workflow runner, and voice search.
 */
export const GEMINI_TTS_VOICES = [
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Leda',
  'Orus',
  'Aoede',
  'Callirrhoe',
  'Autonoe',
  'Enceladus',
  'Iapetus',
  'Umbriel',
  'Algieba',
  'Despina',
  'Erinome',
  'Algenib',
  'Rasalgethi',
  'Laomedeia',
  'Achernar',
  'Alnilam',
  'Schedar',
  'Gacrux',
  'Pulcherrima',
  'Achird',
  'Zubenelgenubi',
  'Vindemiatrix',
  'Sadachbia',
  'Sadaltager',
  'Sulafat',
] as const

export type GeminiTtsVoice = (typeof GEMINI_TTS_VOICES)[number]

/**
 * Official OpenAI `gpt-4o-mini-tts` voice catalog (all 13 voices).
 * Shared single source of truth across creativeContract, workflow runner, and voice search.
 */
export const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'onyx',
  'nova',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar',
] as const

export type OpenAiTtsVoice = (typeof OPENAI_TTS_VOICES)[number]

/**
 * Supported Microsoft Edge neural voices for the optional Edge TTS channel.
 */
export const EDGE_TTS_VOICES = [
  'zh-CN-XiaoxiaoNeural',
  'zh-CN-YunxiNeural',
  'en-US-JennyNeural',
] as const

export type EdgeTtsVoice = (typeof EDGE_TTS_VOICES)[number]

interface BuiltinVoiceDef<T extends string> {
  id: T
  name: string
  description: string[]
  language: string
  gender: StudioVoiceGender
  tags: string[]
}

export const GEMINI_VOICE_CATALOG: readonly BuiltinVoiceDef<GeminiTtsVoice>[] = [
  {
    id: 'Charon',
    name: 'Charon · 沉稳播报男声',
    description: ['Informative · 沉稳理性男声，播音腔克制专业，适合深度科普、纪录片、新闻资讯与课程讲解'],
    language: 'multilingual',
    gender: 'male',
    tags: ['informative', 'steady', 'documentary', 'news', '科普', '纪录片', '播报', '沉稳'],
  },
  {
    id: 'Kore',
    name: 'Kore · 坚定清晰女声',
    description: ['Firm · 成熟清晰女声，吐字果断有信服力，适合科技发布、商业解说、纪录片主旁白与职场女主'],
    language: 'multilingual',
    gender: 'female',
    tags: ['firm', 'clear', 'professional', 'tech', '女声', '清晰', '科普', '商业'],
  },
  {
    id: 'Fenrir',
    name: 'Fenrir · 浑厚张力男声',
    description: ['Excitable · 浑厚有张力的男声，情绪爆发力强，适合纪录大片、游戏预告、体育燃剪与悬疑高潮'],
    language: 'multilingual',
    gender: 'male',
    tags: ['excitable', 'deep', 'dramatic', 'trailer', '浑厚', '纪录片', '预告片', '张力'],
  },
  {
    id: 'Aoede',
    name: 'Aoede · 温润舒展女声',
    description: ['Breezy · 温暖松弛女声，亲和自然带旋律感，适合人文故事、生活方式、治愈短片与品牌独白'],
    language: 'multilingual',
    gender: 'female',
    tags: ['breezy', 'warm', 'storytelling', 'gentle', '温暖', '女声', '故事', '治愈'],
  },
  {
    id: 'Orus',
    name: 'Orus · 干练权威男声',
    description: ['Firm · 稳重果断干练男声，权威扎实，适合企业宣传片、硬核工程科普与历史叙事'],
    language: 'multilingual',
    gender: 'male',
    tags: ['firm', 'authoritative', 'executive', 'business', '干练', '沉稳', '商业', '权威'],
  },
  {
    id: 'Puck',
    name: 'Puck · 轻快活力男声',
    description: ['Upbeat · 明亮阳光活力男声，节奏轻盈有感染力，适合数码测评、Vlog、创意广告与双人播客搭档'],
    language: 'multilingual',
    gender: 'male',
    tags: ['upbeat', 'energetic', 'friendly', 'podcast', '活泼', '阳光', '播客', '测评'],
  },
  {
    id: 'Zephyr',
    name: 'Zephyr · 明亮清脆女声',
    description: ['Bright · 明亮通透清脆女声，辨识度高，适合资讯快讯、产品功能导览、教育微课与欢快开场'],
    language: 'multilingual',
    gender: 'female',
    tags: ['bright', 'crisp', 'news', 'energetic', '明亮', '清脆', '女主播', '快讯'],
  },
  {
    id: 'Leda',
    name: 'Leda · 青春灵动女声',
    description: ['Youthful · 青春轻盈少女声线，语感活泼俏皮，适合校园剧情、美妆种草与年轻态社媒短视频'],
    language: 'multilingual',
    gender: 'female',
    tags: ['youthful', 'lively', 'sweet', 'social', '少女', '青春', '种草', '灵动'],
  },
  {
    id: 'Erinome',
    name: 'Erinome · 纯净清晰女声',
    description: ['Clear · 纯净均衡柔和女声，字正腔圆耐听，适合长篇知识播报、有声读物与健康医疗科普'],
    language: 'multilingual',
    gender: 'female',
    tags: ['clear', 'clean', 'audiobook', 'educational', '清晰', '有声书', '知识', '女声'],
  },
  {
    id: 'Callirrhoe',
    name: 'Callirrhoe · 随和自然女声',
    description: ['Easy-going · 轻松随和自然女声，对话感舒适，适合日常聊天、播客对谈与轻松生活内容'],
    language: 'multilingual',
    gender: 'female',
    tags: ['easy-going', 'casual', 'conversational', '随和', '自然', '播客', '生活'],
  },
  {
    id: 'Autonoe',
    name: 'Autonoe · 爽朗明快女声',
    description: ['Bright · 爽朗明快知性女声，节奏干净利落，适合品牌介绍、产品讲解与现代职场叙事'],
    language: 'multilingual',
    gender: 'female',
    tags: ['bright', 'articulate', 'modern', '明快', '知性', '讲解', '女声'],
  },
  {
    id: 'Enceladus',
    name: 'Enceladus · 气声低语男声',
    description: ['Breathy · 柔和带气声的亲密男声，氛围感强，适合深夜电台、悬疑旁白与抒情独白'],
    language: 'multilingual',
    gender: 'male',
    tags: ['breathy', 'intimate', 'soft', 'late-night', '气声', '低语', '电台', '抒情'],
  },
  {
    id: 'Iapetus',
    name: 'Iapetus · 清晰直率男声',
    description: ['Clear · 清晰干净直率男声，逻辑节奏分明，适合教程演示、技术解说与产品评测'],
    language: 'multilingual',
    gender: 'male',
    tags: ['clear', 'direct', 'tutorial', 'tech', '清晰', '教程', '科技', '男声'],
  },
  {
    id: 'Umbriel',
    name: 'Umbriel · 淡定从容男声',
    description: ['Easy-going · 淡定从容低压力男声，娓娓道来，适合慢节奏纪录片、随笔散文与播客聊天'],
    language: 'multilingual',
    gender: 'male',
    tags: ['easy-going', 'calm', 'relaxed', 'documentary', '从容', '淡定', '舒缓', '男声'],
  },
  {
    id: 'Algieba',
    name: 'Algieba · 丝滑磁性男声',
    description: ['Smooth · 丝滑圆润磁性男声，质感优雅，适合高端汽车/奢侈品广告、电影感旁白与电台节目'],
    language: 'multilingual',
    gender: 'male',
    tags: ['smooth', 'magnetic', 'luxury', 'radio', '磁性', '丝滑', '广告', '电台'],
  },
  {
    id: 'Despina',
    name: 'Despina · 柔顺优雅女声',
    description: ['Smooth · 柔顺流畅优雅女声，声线精致，适合高端品牌宣传、艺术展览导览与温婉解说'],
    language: 'multilingual',
    gender: 'female',
    tags: ['smooth', 'elegant', 'refined', 'luxury', '优雅', '柔顺', '御姐', '品牌'],
  },
  {
    id: 'Algenib',
    name: 'Algenib · 沙哑沧桑男声',
    description: ['Gravelly · 低沉沙哑带颗粒感的沧桑男声，极富故事感，适合历史纪录、硬汉角色与电影预告'],
    language: 'multilingual',
    gender: 'male',
    tags: ['gravelly', 'deep', 'cinematic', 'story', '沙哑', '沧桑', '低沉', '预告片'],
  },
  {
    id: 'Rasalgethi',
    name: 'Rasalgethi · 博学解说男声',
    description: ['Informative · 博学稳重男声，条理清晰，适合学术科普、百科讲解与行业深度报告'],
    language: 'multilingual',
    gender: 'male',
    tags: ['informative', 'scholarly', 'encyclopedia', '科普', '解说', '专业', '男声'],
  },
  {
    id: 'Laomedeia',
    name: 'Laomedeia · 热情洋溢女声',
    description: ['Upbeat · 热情欢快有朝气的女声，适合活动宣发、种草推荐、短视频口播与儿童/亲子内容'],
    language: 'multilingual',
    gender: 'female',
    tags: ['upbeat', 'cheerful', 'promo', '热情', '活力', '种草', '女声'],
  },
  {
    id: 'Achernar',
    name: 'Achernar · 轻柔舒缓女声',
    description: ['Soft · 轻柔细腻舒缓女声，温柔抚慰，适合冥想助眠、情感治愈、绘本故事与温情片尾'],
    language: 'multilingual',
    gender: 'female',
    tags: ['soft', 'soothing', 'gentle', 'meditation', '温柔', '轻柔', '治愈', '绘本'],
  },
  {
    id: 'Alnilam',
    name: 'Alnilam · 笃定有力男声',
    description: ['Firm · 笃定沉着有力男声，掷地有声，适合战略发布、宣言旁白与严肃专题报道'],
    language: 'multilingual',
    gender: 'male',
    tags: ['firm', 'strong', 'confident', 'manifesto', '坚定', '权威', '男声', '专题'],
  },
  {
    id: 'Schedar',
    name: 'Schedar · 平稳均衡男声',
    description: ['Even · 平稳克制均衡男声，不急不躁，适合长视频解说、有声书朗读与工具使用说明'],
    language: 'multilingual',
    gender: 'male',
    tags: ['even', 'balanced', 'steady', 'audiobook', '平稳', '有声书', '说明', '男声'],
  },
  {
    id: 'Gacrux',
    name: 'Gacrux · 成熟知性女声',
    description: ['Mature · 成熟知性大气女声，阅历感强，适合商业访谈、财经解读、纪录片与高端品牌大片'],
    language: 'multilingual',
    gender: 'female',
    tags: ['mature', 'intellectual', 'documentary', 'brand', '成熟', '知性', '御姐', '纪录片'],
  },
  {
    id: 'Pulcherrima',
    name: 'Pulcherrima · 进取干练女声',
    description: ['Forward · 积极前卫干练女声，节奏明快有冲击力，适合新品发布、创意快闪与商业推销'],
    language: 'multilingual',
    gender: 'female',
    tags: ['forward', 'dynamic', 'launch', '干练', '前卫', '发布', '女声'],
  },
  {
    id: 'Achird',
    name: 'Achird · 亲和友善男声',
    description: ['Friendly · 亲切友善邻家男声，真诚自然，适合客户引导、科普搭档、生活分享与教育视频'],
    language: 'multilingual',
    gender: 'male',
    tags: ['friendly', 'warm', 'approachable', '亲切', '友善', '自然', '男声'],
  },
  {
    id: 'Zubenelgenubi',
    name: 'Zubenelgenubi · 轻松口语男声',
    description: ['Casual · 轻松自然口语化男声，像朋友聊天，适合播客对谈、日常 Vlog 与轻松评论'],
    language: 'multilingual',
    gender: 'male',
    tags: ['casual', 'conversational', 'vlog', '口语', '轻松', '聊天', '男声'],
  },
  {
    id: 'Vindemiatrix',
    name: 'Vindemiatrix · 温婉柔和女声',
    description: ['Gentle · 温婉细腻柔和女声，温暖克制，适合人文故事、诗歌朗诵、历史叙述与情感片'],
    language: 'multilingual',
    gender: 'female',
    tags: ['gentle', 'warm', 'poetic', 'narrative', '温婉', '温柔', '人文', '女声'],
  },
  {
    id: 'Sadachbia',
    name: 'Sadachbia · 生动活泼男声',
    description: ['Lively · 生动活泼富有表现力的男声，适合娱乐解说、动画角色、趣味科普与互动播客'],
    language: 'multilingual',
    gender: 'male',
    tags: ['lively', 'expressive', 'fun', 'animation', '生动', '活泼', '趣味', '男声'],
  },
  {
    id: 'Sadaltager',
    name: 'Sadaltager · 睿智博学男声',
    description: ['Knowledgeable · 睿智博学沉静男声，像资深教授，适合科学纪录片、公开课与深度解析'],
    language: 'multilingual',
    gender: 'male',
    tags: ['knowledgeable', 'wise', 'professor', 'science', '博学', '科普', '纪录片', '沉稳'],
  },
  {
    id: 'Sulafat',
    name: 'Sulafat · 温暖治愈女声',
    description: ['Warm · 温暖饱满治愈女声，亲和感极佳，适合温情品牌片、家庭生活、情感故事与晚安电台'],
    language: 'multilingual',
    gender: 'female',
    tags: ['warm', 'comforting', 'story', 'healing', '温暖', '治愈', '亲切', '女声'],
  },
]

export const OPENAI_VOICE_CATALOG: readonly BuiltinVoiceDef<OpenAiTtsVoice>[] = [
  {
    id: 'marin',
    name: 'Marin · 高自然度现代女声（官方推荐）',
    description: ['OpenAI 新一代官方推荐女声，高自然度、细节丰富、亲切灵动，适合英文/双语产品发布、SaaS 演示与高品质旁白'],
    language: 'multilingual',
    gender: 'female',
    tags: ['recommended', 'natural', 'modern', 'english', 'bilingual', '女声', '英文', '双语', '科技'],
  },
  {
    id: 'cedar',
    name: 'Cedar · 高自然度沉稳男声（官方推荐）',
    description: ['OpenAI 新一代官方推荐男声，质感真实、沉稳专业克制，适合科技纪录片、开发者教程与英文商业路演'],
    language: 'multilingual',
    gender: 'male',
    tags: ['recommended', 'natural', 'steady', 'tech', 'english', '男声', '沉稳', '英文', '科技', '纪录片'],
  },
  {
    id: 'onyx',
    name: 'Onyx · 低沉浑厚权威男声',
    description: ['低沉浑厚有共鸣感的男声，权威感强，适合电影预告片、品牌大片定调与严肃英文/双语旁白'],
    language: 'multilingual',
    gender: 'male',
    tags: ['deep', 'authoritative', 'cinematic', 'trailer', '低沉', '浑厚', '男声', '英文'],
  },
  {
    id: 'nova',
    name: 'Nova · 明亮活力女声',
    description: ['明亮清晰有活力的女声，节奏轻快有朝气，适合社媒短视频、营销种草与产品开场引导'],
    language: 'multilingual',
    gender: 'female',
    tags: ['bright', 'energetic', 'upbeat', 'social', '明亮', '活力', '女声', '种草'],
  },
  {
    id: 'coral',
    name: 'Coral · 温暖友好女声',
    description: ['温暖友好亲切女声，能量感适中，适合生活方式、客户引导、温暖品牌故事与对话'],
    language: 'multilingual',
    gender: 'female',
    tags: ['warm', 'friendly', 'lifestyle', 'story', '温暖', '亲切', '女声'],
  },
  {
    id: 'sage',
    name: 'Sage · 柔和理性知性声线',
    description: ['柔和理性中性偏女声，温和有条理，适合知识科普、概念拆解、冥想与舒缓叙事'],
    language: 'multilingual',
    gender: 'female',
    tags: ['calm', 'thoughtful', 'educational', 'soothing', '理性', '科普', '柔和', '知性'],
  },
  {
    id: 'alloy',
    name: 'Alloy · 中性平衡百搭声线',
    description: ['中性平衡清晰的通用声线，稳健百搭，适合产品说明文、工具导览与多角色基准旁白'],
    language: 'multilingual',
    gender: 'neutral',
    tags: ['neutral', 'balanced', 'versatile', 'clear', '中性', '通用', '平衡', '说明'],
  },
  {
    id: 'ash',
    name: 'Ash · 清晰磁性男声',
    description: ['清晰略带质感与表现力的男声，语调自然有说服力，适合科技解读、深度访谈与品牌故事'],
    language: 'multilingual',
    gender: 'male',
    tags: ['clear', 'expressive', 'confident', 'tech', '磁性', '清晰', '男声', '科技'],
  },
  {
    id: 'ballad',
    name: 'Ballad · 温润叙事声线',
    description: ['温润富有抒情旋律感的叙事声线，适合有声书、文学故事、纪录人文与感性独白'],
    language: 'multilingual',
    gender: 'male',
    tags: ['melodic', 'storytelling', 'audiobook', 'warm', '叙事', '有声书', '抒情', '故事'],
  },
  {
    id: 'echo',
    name: 'Echo · 沉静温和男声',
    description: ['沉静温和圆润男声，咬字平稳耐听，适合知识讲解、播客旁白与长篇叙事'],
    language: 'multilingual',
    gender: 'male',
    tags: ['warm', 'calm', 'steady', 'narration', '温和', '沉静', '男声', '讲解'],
  },
  {
    id: 'fable',
    name: 'Fable · 戏剧表现力英伦感声线',
    description: ['富有表现力与叙事张力的声线（偏英式叙事质感），适合故事演绎、角色配音与创意广告'],
    language: 'multilingual',
    gender: 'neutral',
    tags: ['expressive', 'british', 'storytelling', 'dramatic', '英式', '故事', '戏剧', '有声书'],
  },
  {
    id: 'shimmer',
    name: 'Shimmer · 柔亮清澈女声',
    description: ['柔亮清澈轻盈女声，温暖治愈有光泽感，适合生活方式、美妆护肤与抒情解说'],
    language: 'multilingual',
    gender: 'female',
    tags: ['soft', 'bright', 'warm', 'gentle', '清澈', '温柔', '女声', '治愈'],
  },
  {
    id: 'verse',
    name: 'Verse · 灵动多变表演声线',
    description: ['灵动多变、情绪跟随 instructions 极强的表演声线，适合强情绪台词、广告配音与播客主持'],
    language: 'multilingual',
    gender: 'male',
    tags: ['versatile', 'expressive', 'host', 'creative', '灵动', '表演', '主持', '男声'],
  },
]

export const EDGE_VOICE_CATALOG: readonly BuiltinVoiceDef<EdgeTtsVoice>[] = [
  {
    id: 'zh-CN-XiaoxiaoNeural',
    name: '晓晓 · 微软中文温暖女声',
    description: ['免费微软 Edge 神经语音，普通话清晰自然温暖女声，适合基础中文说明与播报'],
    language: 'zh-CN',
    gender: 'female',
    tags: ['edge', 'free', 'zh-CN', 'mandarin', '免费', '中文', '女声', '播报'],
  },
  {
    id: 'zh-CN-YunxiNeural',
    name: '云希 · 微软中文阳光男声',
    description: ['免费微软 Edge 神经语音，普通话阳光清晰青年男声，适合基础中文讲解与播报'],
    language: 'zh-CN',
    gender: 'male',
    tags: ['edge', 'free', 'zh-CN', 'mandarin', '免费', '中文', '男声', '阳光'],
  },
  {
    id: 'en-US-JennyNeural',
    name: 'Jenny · 微软美式英语女声',
    description: ['免费微软 Edge 神经语音，自然美式英语女声，适合基础英文说明文朗读'],
    language: 'en-US',
    gender: 'female',
    tags: ['edge', 'free', 'en-US', 'english', '免费', '英文', '美式', '女声'],
  },
]

/** Case-insensitive lookup returning the exact canonical voice ID from `allowed`, or undefined. */
export function matchCanonicalVoice<T extends string>(
  allowed: readonly T[],
  raw: string | undefined | null,
): T | undefined {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return undefined
  if ((allowed as readonly string[]).includes(trimmed)) return trimmed as T
  const lower = trimmed.toLowerCase()
  return allowed.find((v) => v.toLowerCase() === lower)
}

export function inferMiniMaxLanguage(voiceId: string, voiceName: string, desc: string): string {
  const hay = `${voiceId} ${voiceName} ${desc}`
  if (/Cantonese|粤语|广东/i.test(hay)) return 'zh-HK'
  if (/Chinese \(Mandarin\)|普通话|中文|male-qn-|female-|bingjiao|hunhou|diantai|qingse|shaonv|yujie|tianmei|chengshu/i.test(hay)) {
    return 'zh-CN'
  }
  if (/^English_|English\b|美式|英式|英语|英文/i.test(hay)) return 'en'
  if (/^Japanese_|日语|日文/i.test(hay)) return 'ja'
  if (/^Korean_|韩语|韩文/i.test(hay)) return 'ko'
  if (/^French_|法语/i.test(hay)) return 'fr'
  if (/^German_|德语/i.test(hay)) return 'de'
  if (/^Spanish_|西班牙语/i.test(hay)) return 'es'
  if (/^Russian_|俄语/i.test(hay)) return 'ru'
  if (/^Arabic_|阿拉伯语/i.test(hay)) return 'ar'
  if (/^Portuguese_|葡萄牙语/i.test(hay)) return 'pt'
  if (/^Italian_|意大利语/i.test(hay)) return 'it'
  if (/[\u4e00-\u9fff]/.test(voiceName) || /[\u4e00-\u9fff]/.test(desc)) return 'zh-CN'
  return 'multilingual'
}

export function inferMiniMaxGender(
  voiceId: string,
  voiceName: string,
  desc: string,
): StudioVoiceGender | undefined {
  const hay = `${voiceId} ${voiceName} ${desc}`.toLowerCase()
  const femaleHit =
    /\b(female|woman|girl|lady|bestie|sister|mother|mom|aunt|princess|queen|goddess|sweet_lady|crisp_girl|news_anchor)\b/.test(hay) ||
    /(女声|女性|女生|女孩|少女|御姐|萝莉|闺蜜|姐姐|阿姨|妈妈|奶奶|小姐姐|女王|甜美|温婉|知性女)/.test(hay)
  const maleHit =
    /\b(male|man|boy|gentleman|brother|father|dad|uncle|king|prince|executive|radio_host|announcer|gentle_youth|male-qn)\b/.test(hay) ||
    /(男声|男性|男生|男孩|少年|青年|大叔|绅士|哥哥|爸爸|爷爷|男主播|霸道|精英|高管|老者)/.test(hay)
  if (femaleHit && !maleHit) return 'female'
  if (maleHit && !femaleHit) return 'male'
  return undefined
}

function inferMiniMaxTags(
  voiceId: string,
  voiceName: string,
  desc: string,
  language: string,
  gender: StudioVoiceGender | undefined,
): string[] {
  const tags = new Set<string>(['minimax', 'system', language])
  if (gender) tags.add(gender)
  const hay = `${voiceId} ${voiceName} ${desc}`
  const rules: Array<[RegExp, string]> = [
    [/News|Anchor|新闻|播报|资讯/i, '播报'],
    [/Radio|Host|主播|电台|主持/i, '主播'],
    [/Document|Science|科普|纪录|解说|讲解/i, '解说'],
    [/Warm|Bestie|Gentle|温暖|温柔|亲切|闺蜜|治愈/i, '温暖'],
    [/Mature|Yujie|chengshu|御姐|成熟|知性/i, '成熟'],
    [/Sweet|Girl|Shaonv|Tianmei|少女|甜美|清脆|可爱/i, '少女'],
    [/Child|Kid|儿童|童声|小孩|萌娃/i, '儿童'],
    [/Deep|Badao|Magnetic|低沉|浑厚|磁性|沉稳/i, '沉稳'],
    [/Executive|Jingying|精英|干练|商务/i, '商务'],
    [/Story|Audiobook|Lyrical|故事|有声书|旁白|抒情/i, '故事'],
  ]
  for (const [re, tag] of rules) {
    if (re.test(hay)) tags.add(tag)
  }
  return [...tags]
}

export function mapMiniMaxSystemVoice(v: SystemVoice, ready: boolean): StudioVoiceItem {
  const descJoined = v.description.join(' ')
  const language = inferMiniMaxLanguage(v.voiceId, v.voiceName, descJoined)
  const gender = inferMiniMaxGender(v.voiceId, v.voiceName, descJoined)
  const tags = inferMiniMaxTags(v.voiceId, v.voiceName, descJoined, language, gender)
  return {
    id: v.voiceId,
    name: v.voiceName || v.voiceId,
    channel: 'minimax',
    source: 'system',
    description: v.description.length > 0 ? v.description : [v.voiceName || v.voiceId],
    language,
    ...(gender ? { gender } : {}),
    tags,
    ready,
  }
}

export function mapMiniMaxOwnedVoice(v: OwnedVoice, ready: boolean): StudioVoiceItem {
  const kindLabel = v.kind === 'clone' ? '用户复刻音色' : '用户设计音色'
  const label = v.label.trim() || v.voiceId
  return {
    id: v.voiceId,
    name: label,
    channel: 'minimax',
    source: 'owned',
    description: [kindLabel, label],
    language: 'multilingual',
    tags: ['minimax', 'owned', 'custom', v.kind === 'clone' ? '复刻' : '设计', '自定义'],
    ready,
  }
}

export function buildBuiltinChannelVoices(
  channel: 'gemini' | 'openai' | 'edge',
  ready: boolean,
): StudioVoiceItem[] {
  const defs =
    channel === 'gemini'
      ? GEMINI_VOICE_CATALOG
      : channel === 'openai'
        ? OPENAI_VOICE_CATALOG
        : EDGE_VOICE_CATALOG
  return defs.map((d) => ({
    id: d.id,
    name: d.name,
    channel,
    source: 'builtin',
    description: [...d.description],
    language: d.language,
    gender: d.gender,
    tags: [...d.tags],
    ready,
  }))
}
