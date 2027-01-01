const categoryLabels = new Map([
  ['identity', '角色辨识'], ['age', '年龄阶段'], ['wardrobe', '服装与发型'],
  ['scene', '场景与道具'], ['action', '动作方向'], ['gaze', '视线与轴线'],
  ['emotion', '表演情绪'], ['dialogue', '台词与声线'], ['lip_sync', '口型同步'],
])

function point(raw: unknown, duration: number) {
  if (!raw || typeof raw !== 'object') return
  const { number, atSec } = raw as Record<string, unknown>
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0 ||
      typeof atSec !== 'number' || !Number.isFinite(atSec) || atSec < 0 || atSec >= duration) return
  return { label: `第 ${number} 镜 · ${atSec} 秒`, atSec }
}

/** The parent validates the take, SHA and revision before exposing the report. */
export function ContinuityNotes({ notes, duration, onSeek, onAsk }: {
  notes: unknown
  duration: unknown
  onSeek?: (sec: number) => void
  onAsk?: (focus: string) => void
}) {
  if (!Array.isArray(notes) || typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return null
  const rows = notes.slice(0, 8).map((note, i) => {
    const focus = point(note, duration)
    const category = categoryLabels.get(note?.category)
    if (!category || !focus || typeof note.evidence !== 'string' || !note.evidence ||
        typeof note.suggestion !== 'string' || !note.suggestion ||
        typeof note.sourceSec !== 'number' || !Number.isFinite(note.sourceSec) || note.sourceSec < 0) return null
    const compare = point(note.compare, duration)
    if (note.compare && !compare) return null
    // Don't insert model-generated evidence or repair text into the director prompt.
    const scope = `${category}疑点：${focus.label}${compare ? '，对照' + compare.label : ''}，核对相邻镜头并提出最小修改方案`
    return (
      <li key={i} className="space-y-1">
        <p className="font-medium">{category} · {focus.label}</p>
        <p>{note.evidence}</p>
        <p className="st-cap">画面源片 {note.sourceSec} 秒 · 建议：{note.suggestion}</p>
        <div className="flex flex-wrap gap-1">
          {onSeek && (
            <button type="button" className="st-btn st-btn-sm max-md:min-h-11"
              aria-label={`定位${focus.label}的${category}疑点`} onClick={() => onSeek(focus.atSec)}>
              定位疑点
            </button>
          )}
          {compare && (onSeek ? (
            <button type="button" className="st-btn st-btn-sm max-md:min-h-11" onClick={() => onSeek(compare.atSec)}>
              对照{compare.label}
            </button>
          ) : <span>对照{compare.label}</span>)}
          {onAsk && (
            <button type="button" className="st-btn st-btn-sm max-md:min-h-11" title="生成导演复核草稿，不会直接修改成片"
              aria-label={`复核${focus.label}的${category}疑点`} onClick={() => onAsk(scope)}>
              复核此处
            </button>
          )}
        </div>
      </li>
    )
  })
  return rows.some(Boolean) ? (
    <section className="space-y-1" aria-label="跨镜头复核">
      <h4 className="font-medium">连续性疑点</h4>
      <ul className="space-y-2">{rows}</ul>
    </section>
  ) : null
}
