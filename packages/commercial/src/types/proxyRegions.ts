/**
 * 反封复盘 2026-08(#1)— 出口代理地域(国家码)→ accept_language 的映射。
 *
 * 设计倒置:persona 在建号时随机生成,发生在管理员选代理**之后**,所以不能
 * "校验 persona 地域 == 代理地域";而是**让代理地域驱动 persona 生成**——给账号
 * 配一个某国住宅代理,就生成该国 locale 的 persona,IP/语言/时区天然一致。
 *
 * key = egress_proxies.region 存的国家码;value = accept_language 池里的完整串
 * (再经 ACCEPT_LANGUAGE_TIMEZONE 推出时区),保证"代理国 → 语言 → 时区"一条链自洽。
 * 代理未设 region(NULL)→ generatePersona 不传 region → 回到随机(旧行为)。
 */
const REGION_ACCEPT_LANGUAGE: Record<string, string> = {
  US: 'en-US,en;q=0.9',
  GB: 'en-GB,en;q=0.9',
  CN: 'zh-CN,zh;q=0.9,en;q=0.8',
  JP: 'ja-JP,ja;q=0.9,en;q=0.8',
  DE: 'de-DE,de;q=0.9,en;q=0.8',
}

/** egress_proxies.region 允许的国家码(admin 校验用)。NULL 也允许(= 不绑地域)。 */
export const SUPPORTED_PROXY_REGIONS = Object.freeze(
  Object.keys(REGION_ACCEPT_LANGUAGE),
) as ReadonlyArray<string>

/** 代理国 → 与 ACCEPT_LANGUAGE_TIMEZONE 一致的 IANA 时区。 */
export const PROXY_REGION_TIMEZONE: Readonly<Record<string, string>> = Object.freeze({
  US: 'America/New_York',
  GB: 'Europe/London',
  CN: 'Asia/Shanghai',
  JP: 'Asia/Tokyo',
  DE: 'Europe/Berlin',
})

export function timezoneForProxyRegion(region: string | null | undefined): string | null {
  if (!region) return null
  return PROXY_REGION_TIMEZONE[region] ?? null
}

export function countryForTimezone(tz: string | null | undefined): string | null {
  if (!tz) return null
  for (const [country, mapped] of Object.entries(PROXY_REGION_TIMEZONE)) {
    if (mapped === tz) return country
  }
  return null
}

/** 判定一个字符串是否合法的代理地域码。 */
export function isSupportedProxyRegion(region: unknown): region is string {
  return typeof region === 'string' && region in REGION_ACCEPT_LANGUAGE
}

/** An unconfigured region must fall back to the seeded persona selection. */
export function personaLanguage(region: string | null | undefined): string | undefined {
  return region != null ? REGION_ACCEPT_LANGUAGE[region] : undefined
}
