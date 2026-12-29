import * as assert from 'node:assert/strict'
/**
 * Tests for engine/codexShared — codex spawn 路径共享 helper(M1a 从旧
 * codexRunner.ts 抽离的 6 符号)。effort 归一 / provider 路由覆盖用例移植自
 * P1f 删除的 codexRunnerArgs.test.ts(exec argv 主体不复活,只搬 helper 段);
 * buildCodexEnv scrub 是安全红线(codex 进程不得见 OpenClaude/Anthropic 凭证),
 * 补锁死用例。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/codexShared.test.ts
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  _sanitizeThreadId,
  buildCodexEnv,
  buildCodexLongContextArgs,
  buildCodexModelCatalogArgs,
  buildCodexMultiAgentDisableArgs,
  buildCodexProviderConfigArgs,
  buildCodexReasoningSummaryArgs,
  buildCodexTelemetryHardeningArgs,
  codexReasoningEffortConfig,
  copyImagePathsToPublicDir,
  readCodexAuthFingerprint,
} from '../engine/codexShared.js'

/** 从 `-c a=b -c c=d` 的扁平数组里取出 key=value 对(过滤 '-c' 分隔符)。 */
function pairsOf(args: string[]): string[] {
  return args.filter((a) => a !== '-c')
}

describe('codexReasoningEffortConfig', () => {
  it('known GPT-5.6 models use their own default for missing/invalid input', () => {
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-sol', undefined), [
      '-c',
      'model_reasoning_effort="xhigh"',
    ])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-terra', 'turbo'), [
      '-c',
      'model_reasoning_effort="xhigh"',
    ])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-luna', null), [
      '-c',
      'model_reasoning_effort="medium"',
    ])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.5', undefined), [])
  })

  it('returns -c slot for direct levels', () => {
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-sol', 'low'), ['-c', 'model_reasoning_effort="low"'])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-terra', 'medium'), [
      '-c',
      'model_reasoning_effort="medium"',
    ])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-luna', 'high'), ['-c', 'model_reasoning_effort="high"'])
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-sol', 'xhigh'), ['-c', 'model_reasoning_effort="xhigh"'])
  })

  it('Codex 0.144 passes max through without downgrading to xhigh', () => {
    assert.deepEqual(codexReasoningEffortConfig('gpt-5.6-sol', 'max'), ['-c', 'model_reasoning_effort="max"'])
  })

  it('qwen3.8-max only accepts its three Codex Responses efforts and defaults to xhigh', () => {
    assert.deepEqual(codexReasoningEffortConfig('qwen3.8-max', undefined), [
      '-c',
      'model_reasoning_effort="xhigh"',
    ])
    for (const effort of ['low', 'medium', 'xhigh']) {
      assert.deepEqual(codexReasoningEffortConfig('qwen3.8-max', effort), [
        '-c',
        `model_reasoning_effort="${effort}"`,
      ])
    }
    assert.deepEqual(codexReasoningEffortConfig('qwen3.8-max', 'high'), [
      '-c',
      'model_reasoning_effort="xhigh"',
    ])
    assert.deepEqual(codexReasoningEffortConfig('qwen3.8-max-preview', 'xhigh'), [
      '-c',
      'model_reasoning_effort="xhigh"',
    ])
  })
})

describe('buildCodexLongContextArgs', () => {
  it('selects an effective 400K for Astra only on the new tier', () => {
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.3-astra-400k'), ['-c', 'model_context_window=421053'])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.3-astra'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.3-astra-1m'), [])
  })

  it('injects 1M window only for GPT 1M twins', () => {
    assert.deepEqual(buildCodexLongContextArgs('gpt-5.6-sol-1m'), [
      '-c',
      'model_context_window=1000000',
      '-c',
      'model_auto_compact_token_limit=900000',
    ])
    assert.deepEqual(buildCodexLongContextArgs('gpt-5.6-sol'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-5.6-terra'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.1-sol-1m'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6-astra-1m'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6-luna-1m'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.2-astra-1m'), [])
    assert.deepEqual(buildCodexLongContextArgs('gpt-6.2-sol-1m'), [])
  })
})

describe('buildCodexModelCatalogArgs', () => {
  it('injects the trusted platform catalog only for exact qwen3.8-max', () => {
    assert.deepEqual(buildCodexModelCatalogArgs('qwen3.8-max'), [
      '-c',
      'model_catalog_json="/run/oc/platform/current/etc-codex/model-catalog.local.json"',
    ])
    assert.deepEqual(buildCodexModelCatalogArgs('Qwen3.8-Max'), [])
    assert.deepEqual(buildCodexModelCatalogArgs('qwen3.8-max-preview'), [])
    assert.deepEqual(buildCodexModelCatalogArgs('gpt-5.6-sol'), [])
  })
})

describe('buildCodexProviderConfigArgs', () => {
  it('maps OC_CODEX_* env to TOML -c overrides and omits removed codex 0.180.0 keys', () => {
    const args = buildCodexProviderConfigArgs({
      OC_CODEX_MODEL_PROVIDER: 'api111',
      OC_CODEX_BASE_URL: 'https://yunwu.ai/v1',
      OC_CODEX_WIRE_API: 'responses',
      OC_CODEX_PREFERRED_AUTH_METHOD: 'apikey',
      OC_CODEX_DISABLE_RESPONSE_STORAGE: '1',
    })
    assert.deepEqual(args, [
      '-c',
      'model_provider="api111"',
      '-c',
      'model_providers.api111.name="api111"',
      '-c',
      'model_providers.api111.base_url="https://yunwu.ai/v1"',
      '-c',
      'model_providers.api111.wire_api="responses"',
      // turn-retry 批:原生 API 重试旋钮(乘性 → 单 API 调用最多 12 次尝试)。
      '-c',
      'model_providers.api111.request_max_retries=1',
      '-c',
      'model_providers.api111.stream_max_retries=5',
    ])
    assert.ok(!args.some((a) => a.includes('preferred_auth_method')), args.join(' '))
    assert.ok(!args.some((a) => a.includes('disable_response_storage')), args.join(' '))
  })

  it('per-turn route override wins over env defaults, without inheriting env-only fields', () => {
    const args = buildCodexProviderConfigArgs(
      {
        OC_CODEX_MODEL_PROVIDER: 'env_provider',
        OC_CODEX_BASE_URL: 'https://env.example/v1',
        OC_CODEX_PROVIDER_NAME: 'env_name',
        OC_CODEX_WIRE_API: 'chat_completions',
        OC_CODEX_PREFERRED_AUTH_METHOD: 'envauth',
        OC_CODEX_DISABLE_RESPONSE_STORAGE: '0',
      },
      {
        modelProvider: 'route_provider',
        baseUrl: 'http://127.0.0.1:18789/internal/v3/codex-relay/route/abcdef',
        providerName: null,
        wireApi: null,
        preferredAuthMethod: null,
        disableResponseStorage: null,
      },
    )
    assert.deepEqual(args, [
      '-c',
      'model_provider="route_provider"',
      '-c',
      'model_providers.route_provider.name="route_provider"',
      '-c',
      'model_providers.route_provider.base_url="http://127.0.0.1:18789/internal/v3/codex-relay/route/abcdef"',
      '-c',
      'model_providers.route_provider.wire_api="responses"',
      '-c',
      'model_providers.route_provider.request_max_retries=1',
      '-c',
      'model_providers.route_provider.stream_max_retries=5',
    ])
  })

  it('empty override = official OAuth marker → ignores env relay defaults entirely', () => {
    const args = buildCodexProviderConfigArgs(
      {
        OC_CODEX_MODEL_PROVIDER: 'api111',
        OC_CODEX_BASE_URL: 'https://yunwu.ai/v1',
      },
      {},
    )
    assert.deepEqual(args, [])
  })

  it('rejects malformed provider ids and never emits removed codex 0.180.0 -c keys', () => {
    assert.deepEqual(
      buildCodexProviderConfigArgs({
        OC_CODEX_MODEL_PROVIDER: 'bad.provider',
        OC_CODEX_BASE_URL: 'https://yunwu.ai/v1',
      }),
      [],
    )
    const args = buildCodexProviderConfigArgs(
      {
        OC_CODEX_MODEL_PROVIDER: 'api111',
        OC_CODEX_BASE_URL: 'https://yunwu.ai/v1',
        OC_CODEX_PREFERRED_AUTH_METHOD: 'chatgpt',
        OC_CODEX_DISABLE_RESPONSE_STORAGE: 'false',
      },
      {
        modelProvider: 'api111',
        baseUrl: 'http://127.0.0.1:18789/internal/v3/codex-relay/route/test',
        preferredAuthMethod: 'apikey',
        disableResponseStorage: false,
      },
    )
    assert.ok(!args.some((a) => a.includes('preferred_auth_method')), args.join(' '))
    assert.ok(!args.some((a) => a.includes('disable_response_storage')), args.join(' '))
  })

  it('real codex CLI contract (OCV5-1589): provider + telemetry -c args pass app-server initialize', async (t) => {
    // OCV5-1624: normal unit runs may have no Codex. A candidate check must
    // run both routes on the requested binary/image or fail, never skip.
    const expected = process.env.OC_CODEX_CANDIDATE_VERSION
    const binary = process.env.OC_CODEX_CANDIDATE_BIN
    const image = process.env.OC_CODEX_CANDIDATE_IMAGE
    const strict = expected !== undefined || binary !== undefined || image !== undefined
    if (strict) {
      assert.match(expected ?? '', /^\d+\.\d+\.\d+$/, 'expected OC_CODEX_CANDIDATE_VERSION')
      assert.ok(binary === undefined ? image !== undefined : image === undefined && isAbsolute(binary), 'use one absolute binary or an image ID')
      if (image !== undefined) assert.match(image, /^sha256:[a-f0-9]{64}$/)
    }
    const command = image ? 'docker' : binary ?? 'codex'
    const timeout = image ? 20000 : 5000
    const prefix = image ? [
      '--host=unix:///var/run/docker.sock', 'run', '--rm', '-i', '--pull=never', '--network=none',
      '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
      '--memory=512m', '--cpus=1', '--tmpfs=/tmp:rw,nosuid,nodev,size=64m,mode=1777',
      '--env=HOME=/tmp', '--env=CODEX_HOME=/tmp',
      '--entrypoint=/usr/bin/timeout', image, '15s', 'codex',
    ] : []
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-cli-compat-'))
    try {
      const env = { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome }
      const ver = spawnSync(command, [...prefix, '--version'], { encoding: 'utf8', timeout, env })
      if (ver.error || ver.status !== 0) {
        if (strict) assert.fail(`Codex candidate unavailable: ${ver.error?.message ?? ver.stderr}`)
        t.skip('codex CLI not installed on PATH')
        return
      }
      if (strict) assert.equal(ver.stdout.trim(), `codex-cli ${expected}`)
      const initReq = `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'oc-codex-shared-test', version: '0.1' } },
      })}\n`
      const telemetryArgs = buildCodexTelemetryHardeningArgs(
        'http://127.0.0.1:18789/internal/v3/codex-relay/backend-api/codex',
      )
      for (const route of [
        {
          label: 'official_oauth',
          override: {
            modelProvider: 'oc_official_relay',
            baseUrl: 'http://127.0.0.1:18789/internal/v3/codex-relay/backend-api/codex',
            providerName: 'OpenAI (OpenClaude relay)',
            wireApi: 'responses' as const,
            preferredAuthMethod: 'chatgpt' as const,
            disableResponseStorage: true,
            requiresOpenaiAuth: true,
          },
        },
        {
          label: 'api_relay',
          override: {
            modelProvider: 'api111',
            baseUrl: 'http://127.0.0.1:18789/internal/v3/codex-relay/route/test',
            providerName: 'Relay',
            wireApi: 'responses' as const,
            preferredAuthMethod: 'apikey' as const,
            disableResponseStorage: true,
          },
        },
      ]) {
        const providerArgs = buildCodexProviderConfigArgs({}, route.override)
        const result = await new Promise<{
          initLine: string | null
          code: number | null
          stderr: string
        }>((resolve, reject) => {
          const child = spawn(
            command,
            [...prefix, 'app-server', ...providerArgs, ...telemetryArgs, '--listen', 'stdio://'],
            {
              env,
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          )
          let stdout = ''
          let stderr = ''
          let settled = false
          const finish = (val: { initLine: string | null; code: number | null; stderr: string }) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            child.kill('SIGTERM')
            resolve(val)
          }
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            child.kill('SIGKILL')
            reject(new Error(`${route.label}: timed out waiting for initialize, stderr=${stderr}`))
          }, timeout)
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8')
          })
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8')
            const initLine = stdout
              .split('\n')
              .slice(0, -1)
              .map((l) => l.trim())
              .find((l) => l.startsWith('{') && /"id"\s*:\s*1\s*[,}]/.test(l))
            if (initLine) finish({ initLine, code: 0, stderr })
          })
          child.on('error', (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(err)
          })
          child.on('close', (code) => {
            const initLine =
              stdout
                .split('\n')
                .map((l) => l.trim())
                .find((l) => l.startsWith('{') && /"id"\s*:\s*1\s*[,}]/.test(l)) ?? null
            finish({ initLine, code, stderr })
          })
          child.stdin.on('error', reject)
          child.stdin.write(initReq)
        })
        assert.equal(
          result.code,
          0,
          `${route.label}: codex app-server exited ${result.code}, stderr=${result.stderr}`,
        )
        assert.ok(
          !result.stderr.includes('unknown configuration field'),
          `${route.label}: rejected -c field: ${result.stderr}`,
        )
        assert.ok(result.initLine, `${route.label}: missing initialize response, stderr=${result.stderr}`)
        const parsed = JSON.parse(result.initLine) as { id?: number; result?: { userAgent?: string }; error?: unknown }
        assert.equal(parsed.id, 1)
        assert.equal(parsed.error, undefined)
        assert.equal(typeof parsed.result?.userAgent, 'string')
        assert.ok(parsed.result?.userAgent?.trim())
        if (strict) t.diagnostic(JSON.stringify({
          check: 'codex-initialize', route: route.label, version: expected,
          target: image ?? binary ?? 'PATH', protocol: 'app-server/stdio',
        }))
      }
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('turn-retry:provider block 追加原生重试旋钮(request/stream max_retries,乘性→12)', () => {
    // 两旋钮经 codex 0.144 --strict-config 实测接受;乘性 = (request+1)×(stream+1)
    // = 2×6 = 12 次单-API-调用尝试。把 mid-turn capacity 血崩窗口从 ~7s 拉宽到 ~30s+。
    const pairs = pairsOf(
      buildCodexProviderConfigArgs({
        OC_CODEX_MODEL_PROVIDER: 'api222',
        OC_CODEX_BASE_URL: 'https://relay.example/v1',
      }),
    )
    assert.ok(
      pairs.includes('model_providers.api222.request_max_retries=1'),
      pairs.join(' '),
    )
    assert.ok(
      pairs.includes('model_providers.api222.stream_max_retries=5'),
      pairs.join(' '),
    )
    // 两键都挂在具体 provider id 下(provider-scoped,不是顶层键)。
    assert.ok(!pairs.some((p) => /^(?:request|stream)_max_retries=/.test(p)), pairs.join(' '))
    // 官方 OAuth 空 override(无 provider block)不产任何 retry 键。
    assert.deepEqual(buildCodexProviderConfigArgs({}, {}), [])
  })
})

describe('buildCodexTelemetryHardeningArgs — 遥测/自更新封堵(C1 双保险)', () => {
  it('总是关 analytics / otel(trace+metrics)/ 启动更新检查', () => {
    const pairs = pairsOf(buildCodexTelemetryHardeningArgs())
    assert.ok(pairs.includes('analytics.enabled=false'), pairs.join(' '))
    assert.ok(pairs.includes('otel.trace_exporter="none"'), pairs.join(' '))
    assert.ok(pairs.includes('otel.metrics_exporter="none"'), pairs.join(' '))
    assert.ok(pairs.includes('check_for_update_on_startup=false'), pairs.join(' '))
    // 每个键前都有 '-c'
    assert.equal(buildCodexTelemetryHardeningArgs().filter((a) => a === '-c').length, pairs.length)
  })

  it('探针实测偏离锁定:不使用 log_exporter(0.137 非有效键)', () => {
    const flat = buildCodexTelemetryHardeningArgs('http://127.0.0.1:18789/x').join(' ')
    assert.ok(!flat.includes('log_exporter'), flat)
  })

  it('给了 loopback relay base → 追加 chatgpt_base_url 顶层键(引号包裹)', () => {
    const base = 'http://127.0.0.1:18789/internal/v3/codex-relay/backend-api/codex'
    const pairs = pairsOf(buildCodexTelemetryHardeningArgs(base))
    assert.ok(pairs.includes(`chatgpt_base_url="${base}"`), pairs.join(' '))
  })

  it('缺 base(legacy naked 路径)→ 省略 chatgpt_base_url,其余照常', () => {
    for (const empty of [undefined, null, '', '   ']) {
      const pairs = pairsOf(buildCodexTelemetryHardeningArgs(empty))
      assert.ok(!pairs.some((p) => p.startsWith('chatgpt_base_url=')), `empty=${JSON.stringify(empty)}`)
      assert.ok(pairs.includes('analytics.enabled=false'))
    }
  })
})

describe('buildCodexEnv — 凭证 scrub(安全红线)', () => {
  const patched: string[] = []
  const setEnv = (k: string, v: string) => {
    patched.push(k)
    process.env[k] = v
  }
  afterEach(() => {
    for (const k of patched.splice(0)) Reflect.deleteProperty(process.env, k)
  })

  it('scrubs exact keys and OPENCLAUDE_/ANTHROPIC_/CLAUDE_CODE_ prefixes, keeps the rest', () => {
    setEnv('ANTHROPIC_API_KEY', 'sk-secret')
    setEnv('ANTHROPIC_BASE_URL', 'http://172.31.0.1:18892')
    setEnv('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-secret')
    setEnv('OPENCLAUDE_GATEWAY_TOKEN', 'gw-secret')
    setEnv('OPENCLAUDE_V3_CONTAINER_TOKEN', 'container-secret')
    setEnv('MINIMAX_API_KEY', 'mm-secret')
    setEnv('DEEPSEEK_API_KEY', 'ds-secret')
    setEnv('EMBEDDING_API_KEY', 'emb-secret')
    setEnv('GEMINI_API_KEY', 'gem-secret')
    setEnv('GOOGLE_API_KEY', 'goog-secret')
    setEnv('SKILL_EMBEDDING_API_KEY', 'skill-emb-secret')
    setEnv('DASHSCOPE_API_KEY', 'dash-secret')
    setEnv('OC_TEST_HARMLESS_VAR', 'keep-me')
    const env = buildCodexEnv()
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.ANTHROPIC_BASE_URL, undefined)
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    assert.equal(env.OPENCLAUDE_GATEWAY_TOKEN, undefined)
    assert.equal(env.OPENCLAUDE_V3_CONTAINER_TOKEN, undefined, 'prefix scrub must cover container token')
    assert.equal(env.MINIMAX_API_KEY, undefined)
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
    assert.equal(env.EMBEDDING_API_KEY, undefined)
    assert.equal(env.GEMINI_API_KEY, undefined)
    assert.equal(env.GOOGLE_API_KEY, undefined)
    assert.equal(env.SKILL_EMBEDDING_API_KEY, undefined)
    assert.equal(env.DASHSCOPE_API_KEY, undefined)
    assert.equal(env.OC_TEST_HARMLESS_VAR, 'keep-me')
  })

  it('nit1:剥除全大小写 proxy 变体 + 强制 NO_PROXY loopback/网关', () => {
    setEnv('HTTP_PROXY', 'http://172.31.0.1:18892')
    setEnv('http_proxy', 'http://172.31.0.1:18892')
    setEnv('HTTPS_PROXY', 'http://172.31.0.1:18892')
    setEnv('https_proxy', 'http://172.31.0.1:18892')
    setEnv('ALL_PROXY', 'socks5://172.31.0.1:1080')
    setEnv('all_proxy', 'socks5://172.31.0.1:1080')
    const env = buildCodexEnv()
    for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      assert.equal(env[k], undefined, `proxy var ${k} must be scrubbed (A 网络面 fail-closed 前提)`)
    }
    // 正向声明:NO_PROXY 两变体都被设成 loopback/网关直连
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,172.31.0.1')
    assert.equal(env.no_proxy, '127.0.0.1,localhost,172.31.0.1')
  })
})

describe('_sanitizeThreadId / copyImagePathsToPublicDir', () => {
  it('sanitize strips path separators and shell metacharacters', () => {
    assert.equal(_sanitizeThreadId('thr_abc-123.X'), 'thr_abc-123.X')
    assert.equal(_sanitizeThreadId('../evil/$(rm)'), '..evilrm')
  })

  it('copies images with codex-<thread>-<basename> naming and reports failures', async () => {
    const src = await mkdtemp(join(tmpdir(), 'codex-shared-src-'))
    const dst = await mkdtemp(join(tmpdir(), 'codex-shared-dst-'))
    try {
      const img = join(src, 'ig_cafe.png')
      await writeFile(img, Buffer.from('89504e47', 'hex'))
      const missing = join(src, 'nope.png')
      const { copied, failedNames } = await copyImagePathsToPublicDir('thr/1', [img, missing], dst)
      assert.equal(copied.length, 1)
      assert.equal(copied[0].publicPath, join(dst, 'codex-thr1-ig_cafe.png'))
      assert.ok(existsSync(copied[0].publicPath))
      assert.deepEqual(failedNames, ['nope.png'])
    } finally {
      await rm(src, { recursive: true, force: true })
      await rm(dst, { recursive: true, force: true })
    }
  })
})

describe('buildCodexMultiAgentDisableArgs (T1)', () => {
  it('默认(未设 env)关闭原生多 agent', () => {
    assert.deepEqual(buildCodexMultiAgentDisableArgs({}), [
      '-c',
      'features.multi_agent_v2=false',
    ])
  })

  it('OC_CODEX_NATIVE_MULTI_AGENT 显式打开 → 不追加(恢复原生)', () => {
    for (const v of ['on', '1', 'true', 'yes', 'ON', 'True']) {
      assert.deepEqual(
        buildCodexMultiAgentDisableArgs({ OC_CODEX_NATIVE_MULTI_AGENT: v }),
        [],
        `env=${v} 应恢复原生多 agent`,
      )
    }
  })

  it('非"显式打开"的杂值(含 off/0/false)仍保持关闭', () => {
    for (const v of ['off', '0', 'false', 'no', 'maybe', '']) {
      assert.deepEqual(buildCodexMultiAgentDisableArgs({ OC_CODEX_NATIVE_MULTI_AGENT: v }), [
        '-c',
        'features.multi_agent_v2=false',
      ])
    }
  })
})

describe('buildCodexReasoningSummaryArgs (T3)', () => {
  it('codex-native provider 默认追加 summary=auto', () => {
    assert.deepEqual(buildCodexReasoningSummaryArgs('codex-native', {}), [
      '-c',
      'model_reasoning_summary="auto"',
    ])
  })

  it('非 codex-native provider → 零变化', () => {
    assert.deepEqual(buildCodexReasoningSummaryArgs('minimax', {}), [])
    assert.deepEqual(buildCodexReasoningSummaryArgs(undefined, {}), [])
    assert.deepEqual(buildCodexReasoningSummaryArgs('', {}), [])
  })

  it('OC_CODEX_REASONING_SUMMARY=off/0/false/no → 不追加(可秒关)', () => {
    for (const v of ['off', '0', 'false', 'no', 'OFF']) {
      assert.deepEqual(
        buildCodexReasoningSummaryArgs('codex-native', { OC_CODEX_REASONING_SUMMARY: v }),
        [],
        `env=${v} 应关闭 summary`,
      )
    }
  })

  it('env 为其它真值/杂值时保持打开(default-true)', () => {
    for (const v of ['auto', 'on', '1', 'true', 'whatever']) {
      assert.deepEqual(
        buildCodexReasoningSummaryArgs('codex-native', { OC_CODEX_REASONING_SUMMARY: v }),
        ['-c', 'model_reasoning_summary="auto"'],
      )
    }
  })
})

describe('readCodexAuthFingerprint (OCV5-1371)', () => {
  it('computes SHA-256 hex across symlinks and detects atomic rename rotation without leaking content', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-auth-home-'))
    const roDir = await mkdtemp(join(tmpdir(), 'codex-auth-ro-'))
    try {
      const targetAuth = join(roDir, 'auth.json')
      const linkAuth = join(codexHome, 'auth.json')
      const payloadA = JSON.stringify({ tokens: { access_token: 'tok-alpha-secret' } })
      const payloadB = JSON.stringify({ tokens: { access_token: 'tok-beta-secret' } })
      await writeFile(targetAuth, payloadA, 'utf8')
      await symlink(targetAuth, linkAuth)

      const fpA = readCodexAuthFingerprint({ CODEX_HOME: codexHome })
      assert.equal(fpA, createHash('sha256').update(payloadA, 'utf8').digest('hex'))
      assert.match(fpA!, /^[0-9a-f]{64}$/)
      assert.ok(!fpA!.includes('tok-alpha-secret'))

      // Simulate host codexDisableFanout atomic write + rename on symlink target
      const tmpPath = join(roDir, 'auth.json.tmp')
      await writeFile(tmpPath, payloadB, 'utf8')
      await rename(tmpPath, targetAuth)

      const fpB = readCodexAuthFingerprint({ CODEX_HOME: codexHome })
      assert.equal(fpB, createHash('sha256').update(payloadB, 'utf8').digest('hex'))
      assert.notEqual(fpB, fpA)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
      await rm(roDir, { recursive: true, force: true })
    }
  })

  it('returns null when auth.json is absent or symlink is dangling', async () => {
    const emptyHome = await mkdtemp(join(tmpdir(), 'codex-auth-empty-'))
    try {
      assert.equal(readCodexAuthFingerprint({ CODEX_HOME: emptyHome }), null)
      await symlink(join(emptyHome, 'nonexistent-target.json'), join(emptyHome, 'auth.json'))
      assert.equal(readCodexAuthFingerprint({ CODEX_HOME: emptyHome }), null)
    } finally {
      await rm(emptyHome, { recursive: true, force: true })
    }
  })
})
