export interface ByteRange {
  /** 起始字节(含),0-based。 */
  start: number
  /** 结束字节(含),0-based,已按 size 收敛到 <= size-1。 */
  end: number
}

/**
 * 解析单段 HTTP `Range` 请求头。
 *
 * @param header 原始 `Range` 头值(如 `bytes=0-499`);undefined/null/空 → null。
 * @param size   文件总字节数(fstat().size)。
 * @returns 合法且可满足的单段区间 {start,end}(闭区间,end 已收敛),否则 null。
 *
 * 支持的三种形式(RFC 7233 单段):
 *   - `bytes=start-end`   显式区间;end 超过文件末尾则收敛到 size-1。
 *   - `bytes=start-`      从 start 到文件末尾。
 *   - `bytes=-suffix`     文件末尾 suffix 个字节;suffix >= size 时收敛为整段。
 *
 * 一律返回 null(→ 调用方 200 全量)的情况:
 *   - 非 `bytes=` 单位;多段(含逗号);缺 `-`;start/end 非纯数字或为负。
 *   - `bytes=-`(start、end 都缺);`bytes=-0`(suffix 为 0,不可满足)。
 *   - start >= size(越界不可满足);start > end(区间倒置)。
 *   - size <= 0(空文件,任何 Range 都不可满足)。
 */
export function parseByteRange(
  header: string | undefined | null,
  size: number,
): ByteRange | null {
  if (typeof header !== 'string') return null
  if (!Number.isFinite(size) || size <= 0) return null

  const trimmed = header.trim()
  const eq = trimmed.indexOf('=')
  if (eq < 0) return null
  // 单位必须恰为 bytes(大小写不敏感);其它单位(如自定义)不支持。
  if (trimmed.slice(0, eq).trim().toLowerCase() !== 'bytes') return null

  const spec = trimmed.slice(eq + 1).trim()
  // 多段(逗号分隔)不支持 —— 直接退回全量,避免 multipart/byteranges 复杂度。
  if (spec.includes(',')) return null

  const dash = spec.indexOf('-')
  if (dash < 0) return null
  const startRaw = spec.slice(0, dash).trim()
  const endRaw = spec.slice(dash + 1).trim()

  // 纯数字(非负整数)校验:允许空串(表示该侧缺省),但非空时必须全为数字。
  const DIGITS = /^[0-9]+$/
  const hasStart = startRaw.length > 0
  const hasEnd = endRaw.length > 0
  if (hasStart && !DIGITS.test(startRaw)) return null
  if (hasEnd && !DIGITS.test(endRaw)) return null

  if (!hasStart) {
    // suffix 形式:bytes=-N → 末尾 N 字节。
    if (!hasEnd) return null // `bytes=-` 两侧全缺
    const suffix = Number(endRaw)
    if (suffix <= 0) return null // `bytes=-0` 不可满足
    const start = suffix >= size ? 0 : size - suffix
    return { start, end: size - 1 }
  }

  const start = Number(startRaw)
  if (start >= size) return null // 越界不可满足 → 调用方退 200 全量

  if (!hasEnd) {
    // bytes=start- → 到文件末尾
    return { start, end: size - 1 }
  }

  let end = Number(endRaw)
  if (end < start) return null // 区间倒置非法
  if (end >= size) end = size - 1 // end 超尾则收敛
  return { start, end }
}
