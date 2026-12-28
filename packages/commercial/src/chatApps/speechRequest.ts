// Caption-driven transcription authorization for ordinary audio files.
// Keep voice-message defaults separate; a quote never inherits those defaults.
type Audio = { quoted?: boolean; kind: string; ref?: { kind: string } }
const action =
  /转写|轉寫|转录|轉錄|听写|聽寫|逐字稿|转(?:成|为)?文字|轉(?:成|為)?文字|\btranscribe\b/i
const negative = /不|没|別|别|勿|禁止|取消|无需|無需|拒绝|\b(?:not|never|don't|without|avoid)\b/i
const question = /(?:如何|怎么|怎样|能否|可以|是否|有没有|支持|收费|多少钱|免费).{0,10}(?:转写|轉寫|转录|轉錄|听写|聽寫|转(?:成|为)?文字)|(?:转写|轉寫|转录|轉錄|听写|聽寫).{0,8}(?:吗|呢|是否|收费|怎么|如何|[?？])|\b(?:how to|can you|does .* support)\b.*transcribe/i
const quoted = /引用|被回复|被回覆|\b(?:quoted|replied)\b/i
const ordinal = /第([12345一二三四五])(?:个|個|段|份|条|條)?/
const object =
  '(?:这|這|我的|新|刚发|剛發|当前|當前|引用|被回复|被回覆|的|里|裡|中|那|全部|所有|每|第[12345一二三四五]|[一两兩些]|[个個段份条條]){0,10}(?:音频|音頻|录音|錄音|语音|語音|文件|附件)?'
// An exception may omit the verb ("转写全部录音，第二段不用"). Require a
// complete object + exclusion so "不用总结" cannot cancel the transcription.
const exclude = '(?:不用|不要|无需|無需|不必|不需要|不转|不轉|跳过|跳過|除外)'
const exception = new RegExp(`^(?:${object}${exclude}|${exclude}${object})$`)

function isTranscriptionCommand(clause: string) {
  return mentionsTranscription(clause) && !negative.test(clause) && !question.test(clause)
}

export function mentionsTranscription(text: string) {
  return action.test(text)
}

export function speechRequest(text: string, audio: Audio[]) {
  const allowed = new Set<Audio>()
  let unclear = false
  if (!mentionsTranscription(text)) {
    for (const item of audio) if (!item.quoted && item.kind === 'voice') allowed.add(item)
    return { allowed, unclear }
  }
  if (/\[语音转写\]/.test(text)) return { allowed, unclear }
  const denied = new Set<Audio>()
  for (const raw of text.split(/[，,。；;！!\n]/)) {
    const clause = raw.trim()
    const omitted = !mentionsTranscription(clause)
    if (omitted && !exception.test(clause.replace(/\s+/g, ''))) continue
    const scope = quoted.test(clause)
    const pool = audio.filter((item) => !!item.quoted === scope)
    const number = clause.match(ordinal)?.[1]
    const at = number ? Math.max('12345'.indexOf(number), '一二三四五'.indexOf(number)) : undefined
    const targets = at === undefined ? pool : pool.slice(at, at + 1)
    // Before the requested ordinal an unread generic file could have been
    // either another recording or a document, shifting even an exclusion.
    if (at !== undefined && pool.slice(0, at).some((item) => item.kind === 'file' && !item.ref))
      unclear = true
    if (omitted || negative.test(clause)) {
      for (const item of targets) denied.add(item)
    } else if (isTranscriptionCommand(clause)) {
      if (!targets.length) unclear = true
      else for (const item of targets) allowed.add(item)
    }
  }
  for (const item of denied) allowed.delete(item)
  if (unclear) allowed.clear()
  return { allowed, unclear }
}
