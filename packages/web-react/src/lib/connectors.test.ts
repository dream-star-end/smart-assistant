import { describe, expect, test } from 'vitest'
import {
  CONNECTOR_TOKEN_EXPIRING_SOON_MS,
  computeConnectorTokenStatus,
  connectionHasTokenWarning,
  connectorErrorText,
} from './connectors'

describe('connectorErrorText', () => {
  test('通用错误码不写死「微博」：知乎 / 知识星球账号出这些码时不能被告知是微博', () => {
    for (const code of [
      'UPSTREAM_FAILED',
      'CONNECTION_ERROR',
      'EXECUTION_FAILED',
      'LOGIN_EXPIRED_ACCOUNT',
    ]) {
      const text = connectorErrorText(code)
      expect(text, code).not.toMatch(/微博/)
      expect(text, code).not.toBe('操作失败，请重试')
    }
    expect(connectorErrorText('UPSTREAM_FAILED')).toMatch(/验证码或风控/)
    expect(connectorErrorText('CONNECTION_ERROR')).toMatch(/重新扫码绑定/)
  })

  test('微博专属码保留微博措辞', () => {
    expect(connectorErrorText('WEIBO_ACTION_FAILED')).toMatch(/^微博/)
    expect(connectorErrorText('WEIBO_WORKER_BUSY')).toMatch(/^微博/)
    expect(connectorErrorText('ZHIHU_UPSTREAM_CHALLENGE')).toMatch(/^知乎/)
  })

  test('未知码 / 空码回退通用文案，绝不暴露裸码', () => {
    expect(connectorErrorText('SOMETHING_NEW')).toBe('操作失败，请重试')
    expect(connectorErrorText(null)).toBe('操作失败，请重试')
    expect(connectorErrorText(undefined)).toBe('操作失败，请重试')
    expect(connectorErrorText('SOMETHING_NEW')).not.toMatch(/SOMETHING_NEW/)
  })

  test('OAUTH_CANCELLED 映射为用户取消授权友好提示', () => {
    expect(connectorErrorText('OAUTH_CANCELLED')).toBe('已取消授权，随时可重新发起')
  })

  test('声明式探测与过期错误码均映射为中文提示', () => {
    expect(connectorErrorText('UPSTREAM_TIMEOUT')).toMatch(/超时/)
    expect(connectorErrorText('TOKEN_EXPIRED')).toMatch(/过期/)
    expect(connectorErrorText('OAUTH_NOT_CONFIGURED')).toMatch(/OAuth/)
  })

  test('P1-1：未安装错误码不再引导去旧 AI 市场形成死循环', () => {
    expect(connectorErrorText('CONNECTOR_NOT_INSTALLED')).toMatch(/当前插件商店/)
    expect(connectorErrorText('CONNECTOR_NOT_INSTALLED')).not.toMatch(/AI 市场/)
    expect(connectorErrorText('NOT_INSTALLED')).toMatch(/当前插件商店/)
    expect(connectorErrorText('NOT_INSTALLED')).not.toMatch(/AI 市场/)
  })
})

describe('declarative token health helpers', () => {
  test('computeConnectorTokenStatus 准确区分 unknown / valid / expiring_soon / expired', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z')
    expect(computeConnectorTokenStatus(null, now)).toBe('unknown')
    expect(computeConnectorTokenStatus(undefined, now)).toBe('unknown')
    expect(computeConnectorTokenStatus('invalid-date', now)).toBe('unknown')
    expect(computeConnectorTokenStatus(new Date(now - 1000).toISOString(), now)).toBe('expired')
    expect(computeConnectorTokenStatus(new Date(now + 60_000).toISOString(), now)).toBe('expiring_soon')
    expect(
      computeConnectorTokenStatus(
        new Date(now + CONNECTOR_TOKEN_EXPIRING_SOON_MS + 60_000).toISOString(),
        now,
      ),
    ).toBe('valid')
  })

  test('connectionHasTokenWarning 在 expired 或 expiring_soon 时返回 true', () => {
    expect(connectionHasTokenWarning({ tokenStatus: 'expired' })).toBe(true)
    expect(connectionHasTokenWarning({ tokenStatus: 'expiring_soon' })).toBe(true)
    expect(connectionHasTokenWarning({ tokenStatus: 'valid' })).toBe(false)
    expect(connectionHasTokenWarning({ tokenStatus: 'unknown' })).toBe(false)
  })
})
