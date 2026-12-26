import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  turnLeaseSigningInput,
  verifyAuthority,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteReceiptV4,
  type TurnLease,
} from '@openclaude/protocol'
import { buildModeTitle, withBuildModeWorkflow } from '../../inbound/appDevelopmentMode.js'
import { attachHistoricalContextImages, buildHistoricalContextPayload } from '../../historicalContextPayload.js'
import { buildImageAttachmentHint } from '../../imageAttachmentHint.js'
import { buildHistoricalContextPrompt } from '../../sessionManager.js'
import { prepareSubmitRunnerPayload } from '../../session/submitContextPrep.js'
import { RemoteContainerLane, type LaneToolHost } from '../containerLane.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import {
  DEFAULT_REMOTE_IMAGE_ONLY_TEXT,
  MAX_HISTORICAL_REMOTE_IMAGES,
  attachHistoricalRemoteImagesToPayload,
  buildRemoteInboundTurnPayload,
  collectRecentHistoricalRemoteImages,
} from '../remoteInboundMultimodal.js'
import {
  remotePoolBackendOf,
  type RemotePoolBinding,
  type RemoteRelayedFrame,
} from '../types.js'

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function makeAntigravityBinding(overrides: Partial<RemotePoolBinding> = {}): RemotePoolBinding {
  const hex = (ch: string) => ch.repeat(64)
  return {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: randomUUID(),
    runId: `run_${randomUUID().slice(0, 8)}`,
    uid: '42',
    containerDbId: '7',
    dockerId: 'ctr_agy_multimodal',
    sessionKey: `agent:main:webchat:dm:agy_mm_${randomUUID().slice(0, 8)}`,
    canonicalModel: 'antigravity-gemini-4-carbon-remote',
    upstreamModel: 'gemini-4-carbon-high',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex('a'),
    coreDigest: hex('b'),
    probeFingerprint: hex('c'),
    manifestSha256: hex('d'),
    generation: '1',
    profileId: randomUUID(),
    authEpoch: 'auth-epoch-1',
    capability: hex('e'),
    expiresAt: Date.now() + 600_000,
    ...overrides,
  }
}

function makeKeyFixture() {
  const kp = generateKeyPairSync('ed25519')
  const keyId = 'k-mm-1'
  const keyring: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])
  const signTurn = (args: { binding: RemotePoolBinding; supportsVision: boolean }) => {
    const now = Date.now()
    const turnKey = createHash('sha256').update(randomUUID()).digest('hex')
    const authorityTurnId = `at-${randomUUID()}`
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: Number(args.binding.uid),
      containerId: Number(args.binding.containerDbId),
      authorityTurnId,
      connectionChallenge: 'challenge-mm-1',
      canonicalModel: args.binding.canonicalModel,
      engine: args.binding.authorityEngine,
      executionDescriptor: {
        capabilityProfile: {},
        capabilitySchemaVersion: 1,
        contextWindow: 200_000,
        supportedEfforts: ['low', 'medium', 'high'],
        supportsVision: args.supportsVision,
      },
      executionBackend: remotePoolBackendOf(args.binding),
      executionRevision: 'rev-1',
      securityEpoch: 1,
      issuedAt: now - 1_000,
      expiresAt: now + 120_000,
    }
    const leasePayload: TurnLease = {
      v: 1,
      keyId,
      uid: payload.uid,
      containerId: payload.containerId,
      authorityTurnId,
      canonicalModel: payload.canonicalModel,
      securityEpoch: payload.securityEpoch,
      connectionChallenge: payload.connectionChallenge,
      issuedAt: now - 1_000,
      expiresAt: now + 600_000,
    }
    const authority = encodeAuthorityEnvelope(
      payload,
      sign(null, authoritySigningInput(payload), kp.privateKey),
    )
    const lease = encodeTurnLeaseEnvelope(
      leasePayload,
      sign(null, turnLeaseSigningInput(leasePayload), kp.privateKey),
    )
    verifyAuthority(authority, keyring, now)
    return { authority, lease, turnKey, payload }
  }
  return { keyring, signTurn }
}

function makeReceipt(
  binding: RemotePoolBinding,
  opts: { authorityTurnId: string; turnKey: string; nativeSessionId: string },
): RemoteReceiptV4 {
  return {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    engineId: binding.engineId,
    driverId: binding.driverId,
    driverVersion: binding.driverVersion,
    driverDigest: binding.driverDigest,
    uid: binding.uid,
    containerDbId: binding.containerDbId,
    dockerId: binding.dockerId,
    operationId: binding.operationId,
    runId: binding.runId,
    sessionKey: binding.sessionKey,
    canonicalModel: binding.canonicalModel,
    upstreamModel: binding.upstreamModel,
    profileId: binding.profileId,
    authEpoch: binding.authEpoch,
    authorityTurnId: opts.authorityTurnId,
    turnKey: opts.turnKey,
    requestId: `req-${randomUUID()}`,
    nativeSessionId: opts.nativeSessionId,
    terminalId: `term-${randomUUID()}`,
    status: 'success',
    nativeStatus: 'success',
    usage: {
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    usageSemantics: 'antigravity_per_turn_v1',
    usageMode: 'per_turn',
    countersBaseline: null,
    countersFinal: { input_tokens: 120, output_tokens: 30 },
    rawEvidenceDigest: 'a'.repeat(64),
    semanticDigest: 'b'.repeat(64),
    provenance: {
      generation: binding.generation,
      manifestHash: binding.manifestSha256,
      coreDigest: binding.coreDigest,
      probeFingerprint: binding.probeFingerprint,
    },
    receiptDigest: 'c'.repeat(64),
  }
}

test('OCV5-893 B1: RemoteEngineAdapter advertises native multimodalInput for vision-enabled remote Antigravity and preserves plain string for local turns', () => {
  const binding = makeAntigravityBinding()
  const { keyring } = makeKeyFixture()
  const baseOpts = {
    agentId: 'main',
    agentBaseDir: '/tmp',
    sessionKey: binding.sessionKey,
    model: binding.canonicalModel,
    config: { auth: {}, gateway: { port: 0, accessToken: '' }, mcpServers: [] } as any,
    executionBackend: remotePoolBackendOf(binding),
  }
  const laneOpts = {
    binding,
    keyring,
    socketPath: '/tmp/nonexistent-agy-mm.sock',
    toolContextFactory: async () => ({
      profile: {} as any,
      env: {},
      platformPrompt: '',
      cleanup: () => {},
    }),
  }

  const visionAdapter = new RemoteEngineAdapter(
    {
      ...baseOpts,
      executionAuthority: {
        executionDescriptor: { supportsVision: true },
      },
    } as any,
    laneOpts,
  )
  assert.equal(visionAdapter.capabilities.multimodalInput, 'native')

  const visionByAuthorityField = new RemoteEngineAdapter(
    {
      ...baseOpts,
      executionAuthority: {
        canonicalModel: binding.canonicalModel,
        engine: 'antigravity',
        supportsVision: true,
        source: 'bridge_signed',
      },
    },
    laneOpts,
  )
  assert.equal(visionByAuthorityField.capabilities.multimodalInput, 'native')

  const textOnlyAdapter = new RemoteEngineAdapter(
    {
      ...baseOpts,
      executionAuthority: {
        executionDescriptor: { supportsVision: false },
      },
    } as any,
    laneOpts,
  )
  assert.equal(textOnlyAdapter.capabilities.multimodalInput, 'text-only')

  // Local (non-remote-driver-v4) turns keep plain string payload with zero regression
  const localPayload = buildRemoteInboundTurnPayload({
    finalText: 'local prompt',
    savedMedia: [{ kind: 'image', path: '/tmp/a.png', mimeType: 'image/png' }],
    executionBackend: undefined,
  })
  assert.equal(localPayload, 'local prompt')

  // Remote turns without images also keep plain string
  const textOnlyRemote = buildRemoteInboundTurnPayload({
    finalText: 'remote text only',
    savedMedia: [{ kind: 'file', path: '/tmp/doc.pdf', mimeType: 'application/pdf' }],
    executionBackend: remotePoolBackendOf(binding),
  })
  assert.equal(textOnlyRemote, 'remote text only')
})

test('OCV5-893 B1 E2E: inbound savedMedia PNG -> RemoteContainerLane materialization -> real python3 antigravity.py encode & media write (mixed, image-only, >9 MiB boundary, supportsVision=false)', async (t) => {
  const keepalive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(keepalive))
  const root = mkdtempSync(join(tmpdir(), 'oc-remote-inbound-mm-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const uploadsDir = join(root, 'uploads')
  const execRoot = join(root, 'exec')
  mkdirSync(uploadsDir, { recursive: true, mode: 0o700 })
  mkdirSync(execRoot, { recursive: true, mode: 0o700 })

  const normalPngPath = join(uploadsDir, 'photo-ok.png')
  writeFileSync(normalPngPath, VALID_1X1_PNG)
  const expectedSha256 = createHash('sha256').update(VALID_1X1_PNG).digest('hex')
  const expectedBase64 = VALID_1X1_PNG.toString('base64')

  // > 9 MiB raw PNG (base64 expands by 4/3 -> > 12 MiB DEFAULT_MAX_IMAGE_BYTES)
  const oversizedPngPath = join(uploadsDir, 'photo-over-9mb.png')
  const over9MiB = Buffer.alloc(9 * 1024 * 1024 + 64, 0x41)
  VALID_1X1_PNG.copy(over9MiB, 0)
  writeFileSync(oversizedPngPath, over9MiB)

  const binding = makeAntigravityBinding()
  const { keyring, signTurn } = makeKeyFixture()
  const nativeSessionId = `sess_${randomUUID().slice(0, 8)}`
  const commandsSent: Array<Record<string, unknown>> = []
  const frames: Array<{ seq: number; frame: RemoteRelayedFrame }> = []
  let nextSeq = 0
  let currentTurnKey = ''

  const host: LaneToolHost = {
    async tools() {
      return [
        {
          name: 'Read',
          description: 'Read a file from the workspace',
          inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
        },
      ]
    },
    async execute() {
      return { content: [{ type: 'text', text: 'unused' }], isError: false }
    },
    async close() {},
  }

  const lane = new RemoteContainerLane(
    {
      agentId: 'main',
      agentBaseDir: execRoot,
      sessionKey: binding.sessionKey,
      model: binding.canonicalModel,
      config: { auth: {}, gateway: { port: 0, accessToken: '' }, mcpServers: [] } as any,
      executionBackend: remotePoolBackendOf(binding),
    },
    {
      binding,
      keyring,
      executionRoot: execRoot,
      trustedMediaRoots: [uploadsDir],
      platformPrompt: 'test-platform-prompt',
      hostFactory: () => host,
      toolContextFactory: async () => ({
        profile: { cwd: execRoot, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        env: {},
        platformPrompt: 'test-platform-prompt',
        cleanup: () => {},
      }),
      call: async (reqPath, body) => {
        if (reqPath === '/admit') {
          return { ok: true, ready: true, seq: nextSeq, nativeSessionId }
        }
        if (reqPath === '/command') {
          const cmd = body.command as Record<string, unknown>
          commandsSent.push(cmd)
          if (cmd.kind === 'newTurn') {
            const turnId = String(cmd.commandId).slice('turn-'.length)
            frames.push({
              seq: ++nextSeq,
              frame: {
                kind: 'turn_settled',
                receipt: makeReceipt(binding, {
                  authorityTurnId: turnId,
                  turnKey: currentTurnKey,
                  nativeSessionId,
                }),
                outcome: { state: 'proven', requestId: `req-${commandsSent.length}` },
              },
            })
          }
          return { ok: true, dispatched: true }
        }
        if (reqPath === '/poll') {
          const afterSeq = Number(body.afterSeq)
          return { ok: true, frames: frames.filter((f) => f.seq > afterSeq) }
        }
        if (reqPath === '/tool/next') return { ok: true }
        if (reqPath === '/recycle') return { ok: true, appStopped: true }
        if (reqPath === '/stop') return { ok: true, stopped: true }
        return { ok: true }
      },
    },
  )
  t.after(() => lane.stopLane().catch(() => {}))

  const submitViaInboundPath = async (opts: {
    userText: string
    savedMedia: Array<{ kind: string; path: string; mimeType: string; sizeHint: string; name: string }>
    supportsVision: boolean
    omitHint?: boolean
  }) => {
    const finalText = opts.omitHint
      ? opts.userText
      : [
          opts.userText,
          '',
          '---',
          buildImageAttachmentHint({
            paths: opts.savedMedia.map((ip) => ({
              path: ip.path,
              mimeType: ip.mimeType,
              sizeHint: ip.sizeHint,
              name: ip.name,
            })),
          }),
        ].join('\n')
    const inboundPayload = buildRemoteInboundTurnPayload({
      finalText,
      savedMedia: opts.savedMedia,
      executionBackend: remotePoolBackendOf(binding),
    })
    assert.ok(Array.isArray(inboundPayload), 'remote turn with image must emit TurnInputBlock[]')

    const signed = signTurn({ binding, supportsVision: opts.supportsVision })
    currentTurnKey = signed.turnKey
    const validated = lane.validateTurnSubmission({
      input: inboundPayload,
      turnKey: signed.turnKey,
      modelAuthority: {
        authorityEnvelope: signed.authority,
        leaseEnvelope: signed.lease,
        executionDescriptor: {
          canonicalModel: binding.canonicalModel,
          executionBackend: remotePoolBackendOf(binding),
          contextWindow: 200_000,
          capabilityZero: false,
          supportsThinking: true,
          supportsVision: opts.supportsVision,
          supportedEfforts: ['low', 'medium', 'high'],
        },
      },
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    return await lane.executeTurn(validated, {
      onNativeSession: () => {},
      onSubmitted: () => {},
      onSecurityEvent: () => {},
      onPresentationItem: () => {},
    })
  }

  // 1. Mixed text + saved PNG attachment -> materialized to base64 (path stripped!) and dispatched
  await submitViaInboundPath({
    userText: '请描述这张截图里的内容',
    savedMedia: [
      {
        kind: 'image',
        path: normalPngPath,
        mimeType: 'image/png',
        sizeHint: '68B',
        name: 'photo-ok.png',
      },
    ],
    supportsVision: true,
  })
  assert.equal(commandsSent.length, 1)
  const mixedCmd = commandsSent[0]!
  const mixedContent = mixedCmd.content as Array<Record<string, unknown>>
  assert.equal(mixedContent.length, 2)
  assert.equal(mixedContent[1]!.type, 'image')
  assert.equal(mixedContent[1]!.mimeType, 'image/png')
  assert.equal(mixedContent[1]!.data, expectedBase64)
  assert.equal('path' in mixedContent[1]!, false, 'container path MUST be stripped after materialization')

  // 2. Pure image-only (empty userText, omitHint=true) -> fills default text & dispatches base64 PNG
  await submitViaInboundPath({
    userText: '',
    savedMedia: [
      {
        kind: 'image',
        path: normalPngPath,
        mimeType: 'image/png',
        sizeHint: '68B',
        name: 'photo-ok.png',
      },
    ],
    supportsVision: true,
    omitHint: true,
  })
  assert.equal(commandsSent.length, 2)
  const imageOnlyCmd = commandsSent[1]!
  const imageOnlyContent = imageOnlyCmd.content as Array<Record<string, unknown>>
  assert.equal(imageOnlyContent[0]!.text, DEFAULT_REMOTE_IMAGE_ONLY_TEXT)
  assert.equal(imageOnlyContent[1]!.data, expectedBase64)

  // 3. Cross-language real python3 antigravity.py encode() + _AGY_HOST_PY disk write verification!
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')
  const hostMediaTmp = join(root, 'py-host-root')
  mkdirSync(join(hostMediaTmp, 'media'), { recursive: true })
  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      [
        'import base64, hashlib, json, os, pathlib, sys',
        'sys.path.insert(0, sys.argv[1])',
        'from core.contract import load_driver',
        'agy, _, _ = load_driver("antigravity")',
        'mixed = json.loads(sys.argv[2])',
        'img_only = json.loads(sys.argv[3])',
        'host_root = pathlib.Path(sys.argv[4])',
        'r1 = agy.encode({**mixed, "commandId": "cmd_mm_1"}, {"initialized": True, "sessionId": "sess_1"})',
        'r2 = agy.encode({**img_only, "commandId": "cmd_mm_2"}, {"initialized": True, "sessionId": "sess_1"})',
        'p1 = json.loads(r1["lines"][0])',
        'p2 = json.loads(r2["lines"][0])',
        'img = p1["images"][0]',
        'decoded = base64.b64decode(img["data"], validate=True)',
        'out_path = host_root / "media" / "turn-1-img-0.png"',
        'out_path.write_bytes(decoded)',
        'print(json.dumps({',
        '  "mixed_prompt": p1["prompt"],',
        '  "mixed_count": len(p1["images"]),',
        '  "mixed_mime": img["mimeType"],',
        '  "mixed_sha256": img["sha256"],',
        '  "written_sha256": hashlib.sha256(out_path.read_bytes()).hexdigest(),',
        '  "written_bytes": out_path.stat().st_size,',
        '  "only_prompt": p2["prompt"],',
        '  "only_count": len(p2["images"]),',
        '  "only_sha256": p2["images"][0]["sha256"],',
        '}))',
      ].join('\n'),
      join(repoRoot, 'scripts', 'agent-remote'),
      JSON.stringify(mixedCmd),
      JSON.stringify(imageOnlyCmd),
      hostMediaTmp,
    ],
    { encoding: 'utf8' },
  )
  const pyRes = JSON.parse(pyOut) as {
    mixed_prompt: string
    mixed_count: number
    mixed_mime: string
    mixed_sha256: string
    written_sha256: string
    written_bytes: number
    only_prompt: string
    only_count: number
    only_sha256: string
  }
  assert.ok(pyRes.mixed_prompt.includes('请描述这张截图里的内容'))
  assert.equal(pyRes.mixed_count, 1)
  assert.equal(pyRes.mixed_mime, 'image/png')
  assert.equal(pyRes.mixed_sha256, expectedSha256)
  assert.equal(pyRes.written_sha256, expectedSha256)
  assert.equal(pyRes.written_bytes, VALID_1X1_PNG.length)
  assert.ok(pyRes.only_prompt.includes(DEFAULT_REMOTE_IMAGE_ONLY_TEXT))
  assert.equal(pyRes.only_count, 1)
  assert.equal(pyRes.only_sha256, expectedSha256)

  // 4. > 9 MiB raw PNG boundary MUST fail closed pre-dispatch with REMOTE_IMAGE_PAYLOAD_TOO_LARGE
  await assert.rejects(
    submitViaInboundPath({
      userText: '太大了',
      savedMedia: [
        {
          kind: 'image',
          path: oversizedPngPath,
          mimeType: 'image/png',
          sizeHint: '9.1MB',
          name: 'photo-over-9mb.png',
        },
      ],
      supportsVision: true,
    }),
    /REMOTE_IMAGE_PAYLOAD_TOO_LARGE/,
  )
  assert.equal(commandsSent.length, 2, 'oversized image (>9 MiB) must reject BEFORE dispatch')

  // 5. supportsVision=false MUST fail closed pre-dispatch with REMOTE_VISION_CONTENT_UNSUPPORTED (never silently drop image!)
  await assert.rejects(
    submitViaInboundPath({
      userText: '无视觉模型发图',
      savedMedia: [
        {
          kind: 'image',
          path: normalPngPath,
          mimeType: 'image/png',
          sizeHint: '68B',
          name: 'photo-ok.png',
        },
      ],
      supportsVision: false,
    }),
    /REMOTE_VISION_CONTENT_UNSUPPORTED/,
  )
  assert.equal(commandsSent.length, 2, 'supportsVision=false must reject BEFORE dispatch')
})

test('OCV5-1017: collectRecentHistoricalRemoteImages & attachHistoricalRemoteImagesToPayload cover failed/recent turns, dedup, caps, and non-vision guard', () => {
  const binding = makeAntigravityBinding()
  const remoteBackend = remotePoolBackendOf(binding)
  const imgFailed = '/home/agent/.openclaude/uploads/failed-turn-shot.png'
  const imgRecent = '/home/agent/.openclaude/uploads/recent-turn-shot.jpg'
  const imgOld = '/home/agent/.openclaude/uploads/old-turn-shot.png'
  const imgCurrent = '/home/agent/.openclaude/uploads/current-turn-shot.webp'

  // 1. Exact repro: prior turn with screenshot failed (no assistant reply), next turn is text-only "继续"
  const failedHistory = [
    {
      role: 'user',
      status: 'sent',
      text: '本地模型怎么有问题',
      _media: [
        { kind: 'image', path: imgFailed, mimeType: 'image/png', filename: 'IMG_5566.png' },
        { kind: 'file', path: '/home/agent/.openclaude/uploads/doc.pdf', mimeType: 'application/pdf' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/vec.svg', mimeType: 'image/svg+xml' },
        { kind: 'image', path: '/etc/passwd', mimeType: 'image/png' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/hidden.png', hidden: true, mimeType: 'image/png' },
      ],
    },
    { role: 'user', status: 'sending', text: '继续' },
  ]
  const attachedFailed = attachHistoricalRemoteImagesToPayload({
    payload: '<openclaude_previous_context>\nUser: 本地模型怎么有问题\n</openclaude_previous_context>\n\n<current_user_message>\n继续\n</current_user_message>',
    historyMessages: failedHistory,
    currentUserText: '继续',
    executionBackend: remoteBackend,
    supportsVision: true,
  })
  assert.ok(Array.isArray(attachedFailed), 'remote vision resume turn must promote payload to multimodal blocks')
  assert.equal(attachedFailed.length, 2)
  assert.equal(attachedFailed[0]!.type, 'text')
  assert.deepEqual(attachedFailed[1], {
    type: 'image',
    path: imgFailed,
    mimeType: 'image/png',
    optional: true,
  })

  // 2. Non-vision remote model & local runner MUST NOT receive historical image blocks
  const nonVisionPayload = attachHistoricalRemoteImagesToPayload({
    payload: 'text-only',
    historyMessages: failedHistory,
    currentUserText: '继续',
    executionBackend: remoteBackend,
    supportsVision: false,
  })
  assert.equal(nonVisionPayload, 'text-only')

  const localPayload = attachHistoricalRemoteImagesToPayload({
    payload: 'local-text',
    historyMessages: failedHistory,
    currentUserText: '继续',
    executionBackend: null,
    supportsVision: true,
  })
  assert.equal(localPayload, 'local-text')

  // 3. Window bound: recent 2 answered user turns included, older turn excluded; /api/media/ url & text fallback supported
  const windowedHistory = [
    {
      role: 'user',
      text: '很早以前的截图',
      _media: [{ kind: 'image', path: imgOld, mimeType: 'image/png' }],
    },
    { role: 'assistant', id: 'srv-old-1', text: '已看旧图' },
    {
      role: 'user',
      text: '看这张图 /home/agent/.openclaude/uploads/text-only-fallback.png',
    },
    { role: 'assistant', id: 'srv-mid-1', text: '已看文字路径图' },
    {
      role: 'user',
      text: '再看最近这张',
      _media: [{ kind: 'image', url: '/api/media/recent-turn-shot.jpg', mimeType: 'image/jpg' }],
    },
    { role: 'assistant', id: 'srv-new-1', text: '已看最近图' },
  ]
  const extracted = collectRecentHistoricalRemoteImages(windowedHistory, '继续分析')
  assert.deepEqual(extracted, [
    { path: '/home/agent/.openclaude/uploads/text-only-fallback.png' },
    { path: imgRecent, mimeType: 'image/jpeg' },
  ])

  // 4. Deduplication against current-turn images + current-turn priority + MAX_HISTORICAL_REMOTE_IMAGES cap
  const manyImagesHistory = [
    {
      role: 'user',
      text: '一堆图',
      _media: [
        { kind: 'image', path: imgCurrent, mimeType: 'image/webp' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/h1.png', mimeType: 'image/png' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/h2.png', mimeType: 'image/png' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/h3.png', mimeType: 'image/png' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/h4.png', mimeType: 'image/png' },
        { kind: 'image', path: '/home/agent/.openclaude/uploads/h5.png', mimeType: 'image/png' },
      ],
    },
  ]
  const combined = attachHistoricalRemoteImagesToPayload({
    payload: [
      { type: 'text', text: '当前轮带新图' },
      { type: 'image', path: imgCurrent, mimeType: 'image/webp' },
    ],
    historyMessages: manyImagesHistory,
    currentUserText: '当前轮带新图',
    executionBackend: remoteBackend,
    supportsVision: true,
  })
  assert.ok(Array.isArray(combined))
  // 1 text + 1 current required image + MAX_HISTORICAL_REMOTE_IMAGES (4) newest historical optional images
  assert.equal(combined.length, 2 + MAX_HISTORICAL_REMOTE_IMAGES)
  assert.equal(combined[1]!.path, imgCurrent)
  assert.equal(combined[1]!.optional, undefined, 'current-turn image must remain required and first')
  assert.deepEqual(
    combined.slice(2).map((b) => b.path),
    [
      '/home/agent/.openclaude/uploads/h2.png',
      '/home/agent/.openclaude/uploads/h3.png',
      '/home/agent/.openclaude/uploads/h4.png',
      '/home/agent/.openclaude/uploads/h5.png',
    ],
  )
})

test('OCV5-1017: prepareSubmitRunnerPayload + RemoteContainerLane carry over historical images and gracefully skip missing/oversized/non-vision optional blocks', async (t) => {
  const keepalive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(keepalive))
  const binding = makeAntigravityBinding()
  const remoteBackend = remotePoolBackendOf(binding)
  const { keyring, signTurn } = makeKeyFixture()
  const root = mkdtempSync(join(tmpdir(), 'oc-remote-hist-mm-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const uploadsDir = join(root, 'uploads')
  mkdirSync(uploadsDir, { recursive: true, mode: 0o700 })
  const validPngPath = join(uploadsDir, 'hist-valid.png')
  const missingPngPath = join(uploadsDir, 'hist-deleted.png')
  const oversizedPngPath = join(uploadsDir, 'hist-oversized.png')
  writeFileSync(validPngPath, VALID_1X1_PNG)
  const oversizedBuf = Buffer.alloc(9 * 1024 * 1024 + 100 * 1024, 0)
  VALID_1X1_PNG.copy(oversizedBuf, 0)
  writeFileSync(oversizedPngPath, oversizedBuf)
  const expectedBase64 = VALID_1X1_PNG.toString('base64')

  // Part A: prepareSubmitRunnerPayload injects optional historical image on fallback context & native handoff
  const imgInUploads = '/home/agent/.openclaude/uploads/647e38df-repro.png'
  const makeStubSession = (overrides: Record<string, unknown> = {}) =>
    ({
      sessionKey: binding.sessionKey,
      channel: 'webchat',
      peerId: 'webmx87zown87vr36',
      agentId: 'main',
      providerTag: 'antigravity',
      turns: 0,
      currentUserText: '继续',
      runner: {
        executionBackend: remoteBackend,
        capabilities: {
          historyMode: 'native-resume',
          multimodalInput: 'native',
        },
      },
      ...overrides,
    }) as never

  const stubDeps = {
    buildModeTitle, withBuildModeWorkflow, attachHistoricalContextImages,
    isRemoteV4ResumeId: () => false,
    parseRemoteV4ResumeId: () => null,
    buildHistoricalContextPrompt,
    buildHistoricalContextPayload,
    prepareEfficiencyTurnNote: async () => null,
    getResumeMapId: () => undefined,
    getResumeHeadPromotedFromHistory: () => undefined,
    forgetResumeEntry: () => {},
    saveResumeMap: () => {},
    awaitResumeMapFlush: async () => {},
    cursorWorkspacePathForSession: () => undefined,
    ccbJsonlExists: () => false,
    resumeIdFor: () => undefined,
  }

  const fallbackPrep = await prepareSubmitRunnerPayload({
    session: makeStubSession(),
    userTextOrBlocks: '继续',
    opts: {
      historicalMessages: [
        {
          role: 'user',
          status: 'sent',
          text: '本地模型怎么有问题',
          _media: [{ kind: 'image', path: imgInUploads, mimeType: 'image/png', filename: 'IMG_5566.png' }],
        },
        { role: 'user', status: 'sending', text: '继续' },
      ],
      modelAuthority: {
        authorityEnvelope: 'env',
        leaseEnvelope: 'lease',
        executionDescriptor: {
          canonicalModel: binding.canonicalModel,
          executionBackend: remoteBackend,
          contextWindow: 200_000,
          capabilityZero: false,
          supportsThinking: true,
          supportsVision: true,
          supportedEfforts: ['low', 'medium', 'high'],
        },
      },
    } as never,
    consumingModelSwitch: false,
    transition: undefined,
    deps: stubDeps,
  })
  assert.ok(Array.isArray(fallbackPrep.runnerPayload), 'fallback historical context must attach image block for remote vision')
  assert.equal(fallbackPrep.runnerPayload.length, 2)
  assert.match(String(fallbackPrep.runnerPayload[0]!.text), /<openclaude_previous_context>/)
  assert.deepEqual(fallbackPrep.runnerPayload[1], {
    type: 'image',
    path: imgInUploads,
    mimeType: 'image/png',
    optional: true,
  })

  // Native handoff path also carries over historical image for remote vision
  const handoffSession = makeStubSession()
  const handoffPrep = await prepareSubmitRunnerPayload({
    session: handoffSession,
    userTextOrBlocks: '接着分析截图',
    opts: {
      historicalMessages: [
        {
          role: 'user',
          text: '看截图',
          _media: [{ kind: 'image', path: imgInUploads, mimeType: 'image/png' }],
        },
        { role: 'assistant', id: 'srv-other-1', text: '初步分析' },
      ],
      modelAuthority: {
        authorityEnvelope: 'env',
        leaseEnvelope: 'lease',
        executionDescriptor: {
          canonicalModel: binding.canonicalModel,
          executionBackend: remoteBackend,
          contextWindow: 200_000,
          capabilityZero: false,
          supportsThinking: true,
          supportsVision: true,
          supportedEfforts: ['low', 'medium', 'high'],
        },
      },
    } as never,
    consumingModelSwitch: true,
    transition: {
      id: 'msw-1',
      sourceEngine: 'ccb',
      summaryText: '上一轮用户上传了报错截图。',
      summaryInjected: false,
    } as never,
    deps: stubDeps,
  })
  assert.ok(Array.isArray(handoffPrep.runnerPayload), 'native handoff must attach image block for remote vision')
  assert.deepEqual(handoffPrep.runnerPayload[1], {
    type: 'image',
    path: imgInUploads,
    mimeType: 'image/png',
    optional: true,
  })

  // Part B: RemoteContainerLane end-to-end behavior with optional historical images
  const execRoot = join(root, 'exec-root')
  mkdirSync(execRoot, { recursive: true, mode: 0o700 })
  const nativeSessionId = `sess_${randomUUID().slice(0, 8)}`
  const commandsSent: Array<Record<string, unknown>> = []
  let nextSeq = 0
  const frames: Array<{ seq: number; frame: RemoteRelayedFrame }> = []
  let currentTurnKey = ''
  const host: LaneToolHost = {
    async tools() {
      return [
        {
          name: 'Read',
          description: 'Read a file from the workspace',
          inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
        },
      ]
    },
    async execute() {
      return { content: [{ type: 'text', text: 'unused' }], isError: false }
    },
    async close() {},
  }
  const lane = new RemoteContainerLane(
    {
      agentId: 'main',
      agentBaseDir: execRoot,
      sessionKey: binding.sessionKey,
      model: binding.canonicalModel,
      config: { auth: {}, gateway: { port: 0, accessToken: '' }, mcpServers: [] } as never,
      executionBackend: remoteBackend,
    },
    {
      binding,
      keyring,
      executionRoot: execRoot,
      trustedMediaRoots: [uploadsDir],
      platformPrompt: 'test-platform-prompt',
      hostFactory: () => host,
      toolContextFactory: async () => ({
        profile: { cwd: execRoot, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        env: {},
        platformPrompt: 'test-platform-prompt',
        cleanup: () => {},
      }),
      call: async (reqPath, body) => {
        if (reqPath === '/admit') {
          return { ok: true, ready: true, seq: nextSeq, nativeSessionId }
        }
        if (reqPath === '/command') {
          const cmd = body.command as Record<string, unknown>
          commandsSent.push(cmd)
          if (cmd.kind === 'newTurn') {
            const turnId = String(cmd.commandId).slice('turn-'.length)
            frames.push({
              seq: ++nextSeq,
              frame: {
                kind: 'turn_settled',
                receipt: makeReceipt(binding, {
                  authorityTurnId: turnId,
                  turnKey: currentTurnKey,
                  nativeSessionId,
                }),
                outcome: { state: 'proven', requestId: `req-hist-${commandsSent.length}` },
              },
            })
          }
          return { ok: true, dispatched: true }
        }
        if (reqPath === '/poll') {
          const afterSeq = Number(body.afterSeq)
          return { ok: true, frames: frames.filter((f) => f.seq > afterSeq) }
        }
        if (reqPath === '/tool/next') return { ok: true }
        if (reqPath === '/recycle') return { ok: true, appStopped: true }
        if (reqPath === '/stop') return { ok: true, stopped: true }
        return { ok: true }
      },
    },
  )
  t.after(() => lane.stopLane().catch(() => {}))

  const runRawInput = async (input: Array<{ type: string; [key: string]: unknown }>, supportsVision: boolean) => {
    const signed = signTurn({ binding, supportsVision })
    currentTurnKey = signed.turnKey
    const validated = lane.validateTurnSubmission({
      input,
      turnKey: signed.turnKey,
      modelAuthority: {
        authorityEnvelope: signed.authority,
        leaseEnvelope: signed.lease,
        executionDescriptor: {
          canonicalModel: binding.canonicalModel,
          executionBackend: remoteBackend,
          contextWindow: 200_000,
          capabilityZero: false,
          supportsThinking: true,
          supportsVision,
          supportedEfforts: ['low', 'medium', 'high'],
        },
      },
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    return await lane.executeTurn(validated, {
      onNativeSession: () => {},
      onSubmitted: () => {},
      onSecurityEvent: () => {},
      onPresentationItem: () => {},
    })
  }

  // B1: Optional valid historical image + missing/oversized optional images -> valid image materialized, bad optional images skipped cleanly!
  await runRawInput(
    [
      { type: 'text', text: '<openclaude_previous_context>...</openclaude_previous_context>\n\n<current_user_message>\n继续\n</current_user_message>' },
      { type: 'image', path: missingPngPath, mimeType: 'image/png', optional: true },
      { type: 'image', path: oversizedPngPath, mimeType: 'image/png', optional: true },
      { type: 'image', path: validPngPath, mimeType: 'image/png', optional: true },
    ],
    true,
  )
  assert.equal(commandsSent.length, 1)
  const b1Content = commandsSent[0]!.content as Array<Record<string, unknown>>
  assert.equal(b1Content.length, 2, 'deleted and oversized optional images must be skipped while keeping valid image')
  assert.equal(b1Content[1]!.type, 'image')
  assert.equal(b1Content[1]!.mimeType, 'image/png')
  assert.equal(b1Content[1]!.data, expectedBase64)
  assert.equal('path' in b1Content[1]!, false)
  assert.equal('optional' in b1Content[1]!, false)
  assert.doesNotMatch(String(commandsSent[0]!.prompt), /\[image\]/, 'optional images must not pollute fallback text prompt')

  // B2: All optional historical images deleted -> degrades gracefully to clean text-only turn (no crash!)
  await runRawInput(
    [
      { type: 'text', text: '继续' },
      { type: 'image', path: missingPngPath, mimeType: 'image/png', optional: true },
    ],
    true,
  )
  assert.equal(commandsSent.length, 2)
  assert.equal(commandsSent[1]!.content, undefined, 'when all optional images are skipped, content must be omitted')
  assert.equal(commandsSent[1]!.prompt, '继续')

  // B3: supportsVision=false with ONLY optional historical image -> drops optional image gracefully without crashing
  await runRawInput(
    [
      { type: 'text', text: '纯文本模型续聊' },
      { type: 'image', path: validPngPath, mimeType: 'image/png', optional: true },
    ],
    false,
  )
  assert.equal(commandsSent.length, 3)
  assert.equal(commandsSent[2]!.content, undefined)
  assert.equal(commandsSent[2]!.prompt, '纯文本模型续聊')
})

