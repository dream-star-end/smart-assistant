// Only complete requests for a table's completion column. A spoken correction
// has no meaning without an already completed highlight operation.
export function parseExcel(text, previousStep) {
  if (typeof text !== 'string' || text.length > 160) return null
  const input = text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    .replace(/^(?:麻烦|请)?(?:你)?(?:帮我|给我)?(?:把|将)?/, '').replace(/[。.!！]+$/, '')
  const step = { type: 'excel', column: '完成率' }
  const previous = previousStep?.type === 'excel' ? previousStep.op : ''
  if (previous && /^(?:撤销(?:上一步|刚才的操作)?|回到上一步|undo)$/.test(input)) {
    return { ...step, op: 'undo' }
  }
  const sort = /^(?:按|按照|根据)?完成率(?:这一列|列)?(从高到低|从大到小|降序|倒序|从低到高|从小到大|升序)(?:排序|排列|排一下|排)?$/.exec(input)
  if (sort) return { ...step, op: 'sort', descending: !/低到高|小到大|升序/.test(sort[1]) }
  if (/^(?:再)?(?:加|新增|添加|增加|插入)(?:一列|个|一个)?(?:完成率)?(?:进度条|数据条)$/.test(input)) {
    return { ...step, op: 'bars' }
  }
  const highlight = /^(?:完成率)?(?:低于|小于|不到)(百分之[零一两二三四五六七八九十百]{1,3}|\d{1,3}(?:\.\d{1,2})?%)(?:的)?(?:完成率|单元格|数据|地区)?(?:都)?(?:标|标成|设为|设成|改成|涂成|标为|高亮为)黄(?:色)?$/.exec(input)
  const correction = previous === 'highlight' &&
    /^(?:(?:不对|不是|改一下|说错了),?)?(?:改成|换成|改为|换为)(百分之[零一两二三四五六七八九十百]{1,3}|\d{1,3}(?:\.\d{1,2})?%)$/.exec(input)
  const raw = highlight?.[1] || correction?.[1]
  if (!raw) return null
  const threshold = raw.endsWith('%') ? Number(raw.slice(0, -1)) : chinesePercent(raw.slice(3))
  if (!Number.isFinite(threshold) || threshold > 100) return null
  return { ...step, op: 'highlight', threshold }
}

function chinesePercent(s) {
  if (s === '一百') return 100
  if (!/^(?:零|[一二三四五六七八九]|[二三四五六七八九]?十[一二三四五六七八九]?)$/.test(s)) return NaN
  const num = c => '零一二三四五六七八九'.indexOf(c)
  if (!s.includes('十')) return num(s)
  const [a, b] = s.split('十')
  return 10 * (a ? num(a) : 1) + (b ? num(b) : 0)
}
