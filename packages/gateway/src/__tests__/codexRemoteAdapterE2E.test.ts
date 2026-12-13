/**
 * End-to-end regression suite for `remote-driver-v4` Codex lanes (`OCV5-746` / `INC-20261113-CODEX-LATE-STOP-CLOSURE` / `OCV5-928`):
 *
 * Exercises real `RemotePoolRelay` + `DriverWorkerClient` (`scripts/agent-remote/drivers/codex.py` +
 * `scripts/agent-remote/core/controller.py`) + `RemotePoolSshHost.forLocalSandbox` +
 * `RemoteEngineAdapter` (`RemoteContainerLane`) + real container `Cc5ToolHost` (`cc5-toolhost-supervisor.py`
 * + `claude-code-best/dist/cli-node.js`):
 *   1. Real container `Cc5ToolHost` executes `Write` on container disk while warm turns reuse the resident app;
 *   2. Withdrawn prompt-privacy nickname recycles the app + local tool host and resumes the bound thread with clean instructions;
 *   3. A node that refuses thread reload/unload after config change fences the lane and closes the undispatched
 *      admission by identity — both immediately and after a late local stop proof (`>5s` past `waitLocalStop()`).
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
  verifyAuthority,
  zeroCountersForUsagePolicy,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteReceiptV4,
  type TurnLease,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { Cc5ToolHost } from '../cc5ToolHost.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import {
  DriverWorkerClient,
  RemoteEngineAdapter,
  RemotePoolRelay,
  RemotePoolSshHost,
  remotePoolBackendOf,
  type RemotePoolBinding,
  type RemotePoolFinancePort,
  type RemotePoolLaneSpec,
} from '../remotePool/index.js'
import {
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
} from '../remotePool/toolCatalog.js'
import { restartRunnerForConfigChange } from '../runnerConfigRestart.js'

const CONTROLLER_PATH = fileURLToPath(
  new URL('../../../../scripts/agent-remote/core/controller.py', import.meta.url),
)
const CONTROLLER_SHA256 = createHash('sha256').update(readFileSync(CONTROLLER_PATH)).digest('hex')
const THREAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface CodexRpcRecord {
  readonly pid: number
  readonly method: string
  readonly params: Record<string, any>
}

function writeExecutable(filePath: string, content: string): string {
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

function makeCodexNodeAppFixture(
  sandbox: string,
  options: { rejectResumeFlagPath: string; rpcsFilePath: string },
): string {
  const rolloutDir = join(sandbox, 'codex-rollouts')
  mkdirSync(rolloutDir, { recursive: true, mode: 0o700 })
  return writeExecutable(
    join(sandbox, 'fake-codex-v4-e2e'),
    `#!/usr/bin/env python3
import hashlib, json, os, pathlib, subprocess, sys

args = sys.argv[1:]
mcp_args = []
for i, a in enumerate(args):
    if a == "-c" and i + 1 < len(args):
        val = args[i + 1]
        if val.startswith("mcp_servers.ocbridge.args="):
            mcp_args = json.loads(val.split("=", 1)[1])

rollout_dir = pathlib.Path(${JSON.stringify(rolloutDir)})
rpcs_file = pathlib.Path(${JSON.stringify(options.rpcsFilePath)})
reject_resume_flag = pathlib.Path(${JSON.stringify(options.rejectResumeFlagPath)})
thread_id = ${JSON.stringify(THREAD_ID)}
local_seq = 0
loaded_threads = set()
cum_in = 0
cum_cached = 0
cum_out = 0

def log_rpc(method, params):
    with rpcs_file.open("a", encoding="utf-8") as rf:
        rf.write(json.dumps({"pid": os.getpid(), "method": method, "params": params}) + "\\n")

for raw in sys.stdin:
    if not raw.strip():
        continue
    msg = json.loads(raw)
    rid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        sys.stdout.write(json.dumps({"id": rid, "result": {"userAgent": "codex-cli/0.167.0"}}, separators=(",", ":")) + "\\n")
        sys.stdout.flush()
    elif method == "account/read":
        sys.stdout.write(json.dumps({"id": rid, "result": {"account": {"email": "codex@example.com", "planType": "pro"}}}, separators=(",", ":")) + "\\n")
        sys.stdout.flush()
    elif method == "model/list":
        sys.stdout.write(json.dumps({
            "id": rid,
            "result": {
                "data": [{
                    "id": "gpt-6-luna",
                    "displayName": "GPT 6 Luna",
                    "supportedReasoningEfforts": [{"reasoningEffort": "low"}, {"reasoningEffort": "medium"}, {"reasoningEffort": "high"}],
                    "defaultReasoningEffort": "low",
                    "inputModalities": ["text"],
                }],
                "nextCursor": None,
            },
        }, separators=(",", ":")) + "\\n")
        sys.stdout.flush()
    elif method in ("thread/start", "thread/resume"):
        tid = params.get("threadId") or thread_id
        thread_id = tid
        log_rpc(method, params)
        if method == "thread/resume" and reject_resume_flag.exists():
            sys.stdout.write(json.dumps({
                "id": rid,
                "error": {"code": -32000, "message": "thread unload or reload refused"},
            }, separators=(",", ":")) + "\\n")
            sys.stdout.flush()
            continue
        rollout_file = rollout_dir / f"{tid}.json"
        replayed = False
        if method == "thread/resume" and tid not in loaded_threads and rollout_file.exists():
            saved = json.loads(rollout_file.read_text(encoding="utf-8"))
            cum_in = int(saved["cum_in"])
            cum_cached = int(saved["cum_cached"])
            cum_out = int(saved["cum_out"])
            replayed = True
        loaded_threads.add(tid)
        sys.stdout.write(json.dumps({
            "id": rid,
            "result": {"thread": {"id": tid}, "model": params.get("model", "gpt-6-luna")},
        }, separators=(",", ":")) + "\\n")
        if replayed and (cum_in > 0 or cum_out > 0):
            sys.stdout.write(json.dumps({
                "method": "thread/tokenUsage/updated",
                "params": {
                    "threadId": tid,
                    "tokenUsage": {
                        "total": {
                            "totalTokens": cum_in + cum_out,
                            "inputTokens": cum_in,
                            "cachedInputTokens": cum_cached,
                            "outputTokens": cum_out,
                            "reasoningOutputTokens": 0,
                        }
                    },
                },
            }, separators=(",", ":")) + "\\n")
        sys.stdout.flush()
    elif method == "turn/start":
        local_seq += 1
        log_rpc(method, params)
        prompt_items = params.get("input") or []
        text = prompt_items[0].get("text", "") if prompt_items else ""
        digest = hashlib.sha256(f"{os.getpid()}:{local_seq}:{text}".encode("utf-8")).hexdigest()[:12]
        turn_id = f"turn_e2e_{digest}"

        sys.stdout.write(json.dumps({"id": rid, "result": {"turn": {"id": turn_id, "status": "inProgress"}}}, separators=(",", ":")) + "\\n")
        sys.stdout.write(json.dumps({
            "method": "turn/started",
            "params": {"threadId": thread_id, "turn": {"id": turn_id, "status": "inProgress"}},
        }, separators=(",", ":")) + "\\n")
        sys.stdout.flush()

        answer_text = f"ack:{text}"
        if text.startswith("WRITE_SENTINEL:"):
            parts = text.split(":", 2)
            target_path = parts[1]
            target_body = parts[2]
            call_id = f"call_write_{digest}"
            tool_args = {"file_path": target_path, "content": target_body}
            sys.stdout.write(json.dumps({
                "method": "item/started",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "item": {
                        "type": "mcpToolCall",
                        "id": call_id,
                        "server": "ocbridge",
                        "tool": "Write",
                        "arguments": tool_args,
                    },
                },
            }, separators=(",", ":")) + "\\n")
            sys.stdout.flush()

            mcp_proc = subprocess.Popen(
                ["/usr/bin/python3", *mcp_args],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            mcp_req = {
                "jsonrpc": "2.0",
                "id": local_seq,
                "method": "tools/call",
                "params": {
                    "name": "Write",
                    "arguments": tool_args,
                    "_meta": {
                        "callId": call_id,
                        "threadId": thread_id,
                        "x-codex-turn-metadata": {"turn_id": turn_id},
                    },
                },
            }
            mcp_out, _ = mcp_proc.communicate(json.dumps(mcp_req) + "\\n", timeout=20)
            mcp_reply = json.loads(mcp_out.splitlines()[0])
            is_err = bool(mcp_reply.get("result", {}).get("isError"))
            sys.stdout.write(json.dumps({
                "method": "item/completed",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "item": {
                        "type": "mcpToolCall",
                        "id": call_id,
                        "server": "ocbridge",
                        "tool": "Write",
                        "arguments": tool_args,
                        "status": "failed" if is_err else "completed",
                    },
                },
            }, separators=(",", ":")) + "\\n")
            answer_text = f"wrote:{not is_err}"

        sys.stdout.write(json.dumps({
            "method": "item/agentMessage/delta",
            "params": {"threadId": thread_id, "turnId": turn_id, "itemId": f"msg_{digest}", "delta": answer_text},
        }, separators=(",", ":")) + "\\n")

        cum_in += 200
        cum_out += 20
        (rollout_dir / f"{thread_id}.json").write_text(
            json.dumps({"cum_in": cum_in, "cum_cached": cum_cached, "cum_out": cum_out}),
            encoding="utf-8",
        )
        sys.stdout.write(json.dumps({
            "method": "thread/tokenUsage/updated",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "tokenUsage": {
                    "total": {
                        "totalTokens": cum_in + cum_out,
                        "inputTokens": cum_in,
                        "cachedInputTokens": cum_cached,
                        "outputTokens": cum_out,
                        "reasoningOutputTokens": 0,
                    },
                    "last": {
                        "totalTokens": 220,
                        "inputTokens": 200,
                        "cachedInputTokens": 0,
                        "outputTokens": 20,
                        "reasoningOutputTokens": 0,
                    },
                },
            },
        }, separators=(",", ":")) + "\\n")
        sys.stdout.write(json.dumps({
            "method": "turn/completed",
            "params": {"threadId": thread_id, "turn": {"id": turn_id, "status": "completed"}},
        }, separators=(",", ":")) + "\\n")
        sys.stdout.flush()
`,
  )
}

async function createCodexV4Lane(
  t: TestContext,
  options: {
    sessionId?: string
    rejectResumeAfterRecycle?: boolean
    localStopProofDelay?: { ms: number }
    hostReadyGate?: { hold?: Promise<void>; entered: boolean }
  } = {},
) {
  const sandbox = mkdtempSync('/tmp/oc-drvtest-codex-e2e-')
  const cwd = join(sandbox, 'cwd')
  const home = join(sandbox, 'home')
  const resRoot = join(sandbox, 'resources')
  const fakeSys = join(sandbox, 'fake-systemd')
  const codexHome = join(sandbox, 'codex-home')
  const executionRoot = join(sandbox, 'tools')
  const rpcsFilePath = join(sandbox, 'codex-rpcs.jsonl')
  const rejectResumeFlagPath = join(sandbox, 'reject-resume.flag')
  for (const dir of [cwd, home, codexHome, executionRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  writeFileSync(join(codexHome, 'auth.json'), '{"token":"redacted"}', { mode: 0o600 })
  if (options.rejectResumeAfterRecycle) {
    writeFileSync(rejectResumeFlagPath, '1\n', { mode: 0o600 })
  }

  const prevEnv = {
    OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    OPENCLAUDE_V3_MASTER_BASE_URL: process.env.OPENCLAUDE_V3_MASTER_BASE_URL,
  }
  process.env.OPENCLAUDE_HOME = home
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')

  const cliPath = makeCodexNodeAppFixture(sandbox, { rejectResumeFlagPath, rpcsFilePath })
  const envExtra: Record<string, string> = {
    OC_REMOTE_RESOURCE_ROOT: resRoot,
    OC_REMOTE_TEST_FAKE_SYSTEMD_DIR: fakeSys,
    OC_REMOTE_NODE_MEMORY_BUDGET: String(4096 * 1024 * 1024),
    OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: String(4096 * 1024 * 1024),
  }

  const worker = new DriverWorkerClient()
  const workerInfo = await worker.info('codex')
  const operationId = randomUUID()
  const runId = randomUUID()
  const sessionId = options.sessionId ?? 'codex_container_e2e'
  const sessionKey = `agent:main:webchat:dm:${sessionId}`
  const upstreamModel = 'gpt-6-luna'
  const canonicalModel = 'gpt-6-luna-remote'
  const profileId = 'c240b4a0-4d0b-49e8-b5d4-77252377ad88'
  const laneRoot = join(sandbox, `run-lane-${operationId}`)
  const probeRoot = join(sandbox, `run-probe-${operationId}`)
  const driverCtx = {
    cliPath,
    nativePath: cliPath,
    codexHome,
    systemCodexRoot: join(sandbox, 'empty-etc-codex'),
  }

  const bootstrapSpec: RemotePoolLaneSpec = {
    controllerPath: CONTROLLER_PATH,
    controllerSha256: CONTROLLER_SHA256,
    manifest: {
      version: 4,
      root: laneRoot,
      driverId: 'codex',
      engineId: 'codex',
      operationId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-1',
      model: upstreamModel,
      driverDigest: workerInfo.driverDigest,
      coreDigest: workerInfo.coreDigest,
    },
    driverContext: driverCtx,
    verifiedProbe: {
      schemaVersion: 4,
      engineId: 'codex',
      driverId: 'codex',
      driverVersion: workerInfo.driverVersion,
      source: 'bootstrap:init',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '0.167.0',
      cliSha256: 'a'.repeat(64),
      models: [
        {
          upstreamModelId: upstreamModel,
          displayName: 'GPT 6 Luna',
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'low',
          supportsAdaptiveThinking: false,
          supportsVision: false,
        },
      ],
      rawResponseSha256: 'b'.repeat(64),
      observedAt: '2026-11-29T00:00:00Z',
    },
  }

  const probed = await RemotePoolSshHost.forLocalSandbox(bootstrapSpec, envExtra).probe(driverCtx, probeRoot)
  const spec: RemotePoolLaneSpec = { ...bootstrapSpec, verifiedProbe: probed.snapshot }
  const host = RemotePoolSshHost.forLocalSandbox(spec, envExtra)

  const binding: RemotePoolBinding = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId,
    runId,
    uid: '3',
    containerDbId: '7',
    dockerId: 'a'.repeat(64),
    sessionKey,
    canonicalModel,
    upstreamModel,
    driverId: 'codex',
    engineId: 'codex',
    authorityEngine: 'codex',
    driverVersion: workerInfo.driverVersion,
    driverDigest: workerInfo.driverDigest,
    coreDigest: workerInfo.coreDigest,
    probeFingerprint: probed.probeFingerprint,
    manifestSha256: remoteCanonicalSha256(spec.manifest),
    generation: '1',
    profileId,
    authEpoch: 'epoch-1',
    capability: 'b'.repeat(64),
    expiresAt: Date.now() + 600_000,
  }

  const kp = generateKeyPairSync('ed25519')
  const keyId = 'e2e-v4-key'
  const keys: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])

  const receipts: RemoteReceiptV4[] = []
  const abandonCauses: Array<{ failureCode: string; diagnostic: string } | null> = []
  let admissionCalls = 0
  let cumulativeBaseline: Readonly<Record<string, number>> = zeroCountersForUsagePolicy(workerInfo.usagePolicy)

  const finance: RemotePoolFinancePort = {
    admit: async (input) => {
      admissionCalls += 1
      const verified = verifyAuthority(input.authorityEnvelope, keys, Date.now())
      const requestId = verified.billingRequestId ?? `req-${verified.authorityTurnId}`
      let bound = false
      return {
        requestId,
        beforeHostStart: async () => {},
        beforeDispatch: async () => {},
        bindNativeThread: async () => {
          if (bound) throw new Error('REMOTE_NATIVE_BILLING_REJECTED')
          bound = true
          return { ...cumulativeBaseline }
        },
        abandonUndispatched: async (cause) => {
          abandonCauses.push(cause ?? null)
          return { state: 'proven', requestId, disposition: 'waived_zero' }
        },
        terminal: async (receipt) => {
          receipts.push(receipt)
          cumulativeBaseline = { ...receipt.countersFinal }
          return { state: 'proven', requestId: receipt.requestId, disposition: 'settled' }
        },
        stop: async () => {},
      }
    },
  }

  const relay = new RemotePoolRelay({
    binding,
    keys,
    host,
    spec,
    journalDir: join(sandbox, 'journal'),
    finance,
    worker,
  })
  const socketPath = join(sandbox, 'relay.sock')
  relay.controlServer.listen(socketPath)
  await once(relay.controlServer, 'listening')

  let signedPayload: ModelAuthorityPayload | undefined
  const renewLease = async (): Promise<{ lease: string; expiresAt: number }> => {
    assert.ok(signedPayload, 'lease renewal requires an active authority')
    const expiresAt = Date.now() + 600_000
    const leasePayload: TurnLease = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7,
      authorityTurnId: signedPayload.authorityTurnId,
      connectionChallenge: 'fixture',
      canonicalModel,
      securityEpoch: 1,
      issuedAt: signedPayload.issuedAt,
      expiresAt,
    }
    return {
      lease: encodeTurnLeaseEnvelope(leasePayload, sign(null, turnLeaseSigningInput(leasePayload), kp.privateKey)),
      expiresAt,
    }
  }

  const executed: Array<{ name: string; args: unknown }> = []
  const errors: Error[] = []
  const config = {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 9, accessToken: 'fixture-token' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    channels: { webchat: { enabled: false } },
    sessions: { dbPath: '' },
    defaults: { model: canonicalModel, permissionMode: 'bypassPermissions' },
  } as unknown as OpenClaudeConfig

  const adapter = new RemoteEngineAdapter(
    {
      sessionKey,
      agentId: 'main',
      config,
      agentBaseDir: cwd,
      model: canonicalModel,
      effortLevel: 'low',
      executionBackend: remotePoolBackendOf(binding),
      sessionId,
    } as EngineCreateOpts,
    {
      binding,
      socketPath,
      keyring: keys,
      executionRoot,
      renewLease,
      hostFactory: (toolRoot, lifecycleId, profile, env) => {
        const inner = new Cc5ToolHost(
          toolRoot,
          lifecycleId,
          { ...profile, mcpConfigPath: null },
          async (req) => ({
            behavior: 'allow',
            updatedInput: ((req.input as Record<string, unknown>) ?? {}),
          }),
          env,
          {
            maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
            maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
          },
        )
        return {
          tools: async () => {
            const tools = await inner.tools()
            if (options.hostReadyGate?.hold) {
              options.hostReadyGate.entered = true
              await options.hostReadyGate.hold
            }
            return tools
          },
          close: async () => {
            await inner.close()
            if (options.localStopProofDelay?.ms) {
              await pause(options.localStopProofDelay.ms)
            }
          },
          execute: (name, args, identity) => {
            executed.push({ name, args })
            return inner.execute(name, args, identity)
          },
        }
      },
    },
  )
  adapter.on('error', (err: Error) => errors.push(err))

  t.after(async () => {
    await adapter.shutdown().catch(() => {})
    await relay.stop().catch(() => {})
    await new Promise<void>((resolve) => {
      relay.controlServer.closeAllConnections()
      relay.controlServer.close(() => resolve())
    })
    await worker.close().catch(() => {})
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
    rmSync(sandbox, { recursive: true, force: true })
  })

  const authority = (label: string, leaseTtlMs = 600_000) => {
    const issuedAt = Date.now()
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7,
      authorityTurnId: randomUUID().replaceAll('-', ''),
      billingRequestId: label,
      connectionChallenge: 'fixture',
      canonicalModel,
      engine: 'codex',
      executionBackend: remotePoolBackendOf(binding),
      securityEpoch: 1,
      executionRevision: 'e2e-v4-r1',
      issuedAt,
      expiresAt: issuedAt + 120_000,
      executionDescriptor: {
        capabilityProfile: {},
        capabilitySchemaVersion: 1,
        contextWindow: 200_000,
        supportsVision: false,
        supportedEfforts: ['low', 'medium', 'high'],
      },
    }
    const leasePayload: TurnLease = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7,
      authorityTurnId: payload.authorityTurnId,
      connectionChallenge: 'fixture',
      canonicalModel,
      securityEpoch: 1,
      issuedAt,
      expiresAt: issuedAt + leaseTtlMs,
    }
    signedPayload = payload
    return {
      a: payload,
      authority: encodeAuthorityEnvelope(payload, sign(null, authoritySigningInput(payload), kp.privateKey)),
      lease: encodeTurnLeaseEnvelope(leasePayload, sign(null, turnLeaseSigningInput(leasePayload), kp.privateKey)),
    }
  }

  const turnParams = (
    signed: { authority: string; lease: string },
    turnKey: string,
    requestId: string,
    prompt = 'ping codex v4',
  ): TurnParams => ({
    input: prompt,
    turnKey,
    requestId,
    onEvent: () => {},
    toolUseIdToName: new Map(),
    sessionTotals: {
      turns: 0,
      totalCostUSD: 0,
    },
    modelAuthority: {
      authorityEnvelope: signed.authority,
      leaseEnvelope: signed.lease,
      executionDescriptor: {
        executionBackend: remotePoolBackendOf(binding),
        canonicalModel,
        contextWindow: 200_000,
        capabilityZero: false,
        supportsThinking: true,
        supportsVision: false,
        supportedEfforts: ['low', 'medium', 'high'],
      },
    },
  })

  const readRpcs = (): CodexRpcRecord[] => {
    if (!existsSync(rpcsFilePath)) return []
    return readFileSync(rpcsFilePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as CodexRpcRecord)
  }

  const until = async (predicate: () => boolean | Promise<boolean>, label: string, attempts = 600) => {
    for (let i = 0; i < attempts; i += 1) {
      if (await predicate()) return
      await pause(20)
    }
    assert.fail(`timed out waiting for ${label}`)
  }

  return {
    cwd,
    turnKey: 'c'.repeat(64),
    adapter,
    relay,
    receipts,
    executed,
    errors,
    authority,
    turnParams,
    readRpcs,
    admissionCalls: () => admissionCalls,
    abandonCauses: () => [...abandonCauses],
    until,
  }
}

test(
  'real container Cc5ToolHost executes Write on container disk and withdrawn nickname is gone from warm thread/resume instructions',
  { timeout: 180_000 },
  async (t) => {
    const nickname = 'Zq746Nick'
    const sessionId = 'codex_container_e2e'
    const h = await createCodexV4Lane(t, { sessionId })
    const sentinelPath = join(h.cwd, 'v4-codex-sentinel.txt')

    h.adapter.setPromptPrivacy({ schemaVersion: 1, profile: { nickname, sessionId } })
    const first = h.authority('req-priv-1')
    const run1 = h.adapter.submitTurn(
      h.turnParams(first, h.turnKey, 'req-priv-1', `WRITE_SENTINEL:${sentinelPath}:V4_TOOL_OK`),
    )
    const summary1 = await run1.summary
    assert.equal(summary1?.isError, false)
    assert.equal(readFileSync(sentinelPath, 'utf8'), 'V4_TOOL_OK')
    assert.equal(h.executed.length, 1)
    assert.equal(h.executed[0]?.name, 'Write')

    const started = h.readRpcs().filter((r) => r.method === 'thread/start')
    assert.equal(started.length, 1)
    assert.ok(String(started[0]?.params?.baseInstructions).includes(nickname))

    h.adapter.setPromptPrivacy({ schemaVersion: 1, profile: null })
    await restartRunnerForConfigChange(h.adapter)

    const second = h.authority('req-priv-2')
    const run2 = h.adapter.submitTurn(h.turnParams(second, 'f'.repeat(64), 'req-priv-2', 'second turn'))
    const summary2 = await run2.summary
    assert.equal(summary2?.isError, false)

    const resumed = h.readRpcs().filter((r) => r.method === 'thread/resume')
    assert.equal(resumed.length, 1, 'warm thread is resumed on recycled app-server')
    assert.equal(resumed[0]?.params?.threadId, THREAD_ID)
    assert.equal(resumed[0]?.params?.excludeTurns, undefined, 'do not change remote driver RPC')
    assert.ok(!String(resumed[0]?.params?.baseInstructions).includes(nickname), 'withdrawn nickname is purged')
    assert.equal(h.receipts.length, 2)
  },
)

for (const lateProof of [false, true]) {
  test(
    `a node that refuses the thread unload fences the lane and closes the undispatched admission${lateProof ? ' after a late local stop proof' : ''}`,
    { timeout: 180_000 },
    async (t) => {
      const nickname = 'Zq746Nick'
      const sessionId = 'codex_container_e2e'
      const localStopProofDelay = { ms: 0 }
      const hostReadyGate: { hold?: Promise<void>; entered: boolean } = { entered: false }
      const h = await createCodexV4Lane(t, {
        sessionId,
        rejectResumeAfterRecycle: true,
        localStopProofDelay,
        hostReadyGate,
      })
      const nodeFrames = (method: string) => h.readRpcs().filter((r) => r.method === method)

      h.adapter.setPromptPrivacy({ schemaVersion: 1, profile: { nickname, sessionId } })
      const first = h.authority('req-unload-1')
      const run1 = h.adapter.submitTurn(h.turnParams(first, h.turnKey, 'req-unload-1'))
      assert.equal((await run1.summary)?.isError, false)
      assert.equal(nodeFrames('turn/start').length, 1)

      h.adapter.setPromptPrivacy({ schemaVersion: 1, profile: null })
      await restartRunnerForConfigChange(h.adapter)

      // When lateProof=true, the genuine stopped Cc5ToolHost reports its proof after
      // RemotePoolRelay.waitLocalStop()'s 5s bound; late /tool/stopped must re-drive
      // stop() and close the undispatched admission by identity without a second turn/start.
      if (lateProof) localStopProofDelay.ms = 6_000
      let ready!: () => void
      hostReadyGate.hold = new Promise<void>((resolve) => {
        ready = resolve
      })

      const second = h.authority('req-unload-2')
      const run2 = h.adapter.submitTurn(h.turnParams(second, 'f'.repeat(64), 'req-unload-2'))
      try {
        await h.until(
          () => hostReadyGate.entered || h.admissionCalls() > 1,
          'new host readiness or premature admission',
        )
        assert.equal(h.admissionCalls(), 1, 'a cached catalog cannot admit before the new tool host is ready')
        assert.equal(nodeFrames('turn/start').length, 1, 'the held new tool host cannot run a second model turn')
      } finally {
        ready()
      }

      await assert.rejects(run2.submitted, /CODEX_RPC_ERROR/)
      const summary2 = await run2.summary
      assert.equal(summary2, null, 'the refused reload aborts before dispatch instead of running on old instructions')
      if (lateProof) {
        // Before the 6s local stop proof completes, relay must still hold the admission open!
        assert.equal(
          h.abandonCauses().length,
          0,
          'undispatched admission must not release before local Cc5ToolHost stop is proven',
        )
      }
      await h.until(() => h.abandonCauses().length === 1, 'the undispatched admission is closed', 600)
      assert.deepEqual(h.abandonCauses(), [
        { failureCode: 'INTERNAL_ERROR', diagnostic: 'codex_rpc_error' },
      ])
      assert.equal(nodeFrames('thread/resume').length, 1)
      assert.equal(nodeFrames('turn/start').length, 1, 'the second turn never reached the node')
      assert.equal(h.receipts.length, 1)
    },
  )
}
