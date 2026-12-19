/**
 * Conformance remote/local task filesystem, AF_UNIX tool.sock roundtrip,
 * SSH proxy spawner, and box-bridge bundle helpers (`OCV5-749`).
 */
import assert from 'node:assert/strict'
import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { remoteCanonicalJson } from '@openclaude/protocol'
import type { LiveNodeConfig, TaskFsClient } from './types.js'

const execFileAsync = promisify(execFile)

export const CONTROLLER_PATH = fileURLToPath(new URL('../core/controller.py', import.meta.url))
export const MCP_CLIENT_PATH = fileURLToPath(new URL('../core/mcp_client.py', import.meta.url))
const BOX_BRIDGE_DIR = fileURLToPath(
  new URL('../../../packages/gateway/box-bridge-mod', import.meta.url),
)

const BOX_BRIDGE_PLUGIN_FILES = [
  '.claude-plugin/plugin.json',
  'hooks/hooks.json',
  'hooks/register.ts',
  'hooks/frames.ts',
] as const

export function loadBoxBridgeBundle(): {
  bridgeSha256: string
  bridgeFiles: Record<string, string>
} {
  const hostBytes = readFileSync(join(BOX_BRIDGE_DIR, 'host.py'))
  const bridgeFiles: Record<string, string> = {
    'host.py': hostBytes.toString('base64'),
  }
  const modHash = createHash('sha256')
  for (const rel of [...BOX_BRIDGE_PLUGIN_FILES].sort()) {
    const raw = readFileSync(join(BOX_BRIDGE_DIR, 'oc-bridge', rel))
    bridgeFiles[`mod/oc-bridge/${rel}`] = raw.toString('base64')
    modHash.update(Buffer.from(`${rel}\0${raw.length}\0`, 'utf8'))
    modHash.update(raw)
  }
  return {
    bridgeSha256: modHash.digest('hex'),
    bridgeFiles,
  }
}

export function createLiveSshSpawner(
  liveCfg?: LiveNodeConfig,
): ((args: string[]) => ChildProcessWithoutNullStreams) | undefined {
  if (!liveCfg?.sshProxyCommands?.length) return undefined
  let sshEgressSeq = 0
  return (args: string[]) => {
    const proxy = liveCfg.sshProxyCommands![sshEgressSeq++ % liveCfg.sshProxyCommands!.length] ?? ''
    const finalArgs = proxy
      ? [
          ...args.slice(0, -2).map((a) => (a === 'ConnectTimeout=10' ? 'ConnectTimeout=25' : a)),
          '-o',
          `ProxyCommand=${proxy}`,
          ...args.slice(-2),
        ]
      : args
    return spawn('/usr/bin/ssh', finalArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: process.env.HOME ?? '/root' },
    })
  }
}

export function postLocalUnixRoundtrip(
  unixSocketPath: string,
  payloadBytes: Buffer,
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        socketPath: unixSocketPath,
        path: '/roundtrip',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payloadBytes.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', rejectPromise)
    req.end(payloadBytes)
  })
}

const REMOTE_FS_HELPER_PY = `
import base64, http.client, json, os, pathlib, socket, sys

req = json.loads(sys.stdin.read())
op = req["op"]
root = pathlib.Path(req["root"])
rel = req.get("rel") or ""
target = (root / rel) if rel else root

if op == "exists":
    print(json.dumps({"exists": target.exists()}))
elif op == "read":
    data = target.read_bytes()
    print(json.dumps({"b64": base64.b64encode(data).decode("ascii")}))
elif op == "write":
    raw = base64.b64decode(req["b64"])
    mode = int(req.get("mode", 0o600))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(raw)
    os.chmod(target, mode)
    print(json.dumps({"ok": True}))
elif op == "roundtrip":
    raw = base64.b64decode(req["b64"])
    sock_path = str(root / "tool.sock")
    class UnixConn(http.client.HTTPConnection):
        def connect(self):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(10.0)
            s.connect(sock_path)
            self.sock = s
    try:
        conn = UnixConn("localhost")
        conn.request("POST", "/roundtrip", body=raw, headers={"Content-Type": "application/json", "Content-Length": str(len(raw))})
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="replace")
        conn.close()
        print(json.dumps({"status": resp.status, "body": body}))
    except Exception as exc:
        print(json.dumps({"status": -1, "error": str(exc)}))
elif op == "wal_check":
    import hashlib, time
    call_id = req["callId"]
    call_key = hashlib.sha256(call_id.encode("utf-8")).hexdigest()
    attempt_p = root / "tool-attempts" / (call_key + ".attempt.json")
    result_p = root / "tool-attempts" / (call_key + ".result.json")
    deadline = time.monotonic() + 15.0
    while not result_p.exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    saved_attempt = attempt_p.read_bytes()
    sock_path = str(root / "tool.sock")
    def post_raw(raw_b):
        class UnixConn(http.client.HTTPConnection):
            def connect(self):
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.settimeout(10.0)
                s.connect(sock_path)
                self.sock = s
        conn = UnixConn("localhost")
        try:
            conn.request("POST", "/roundtrip", body=raw_b, headers={"Content-Type": "application/json", "Content-Length": str(len(raw_b))})
            resp = conn.getresponse()
            resp.read()
            return resp.status
        finally:
            conn.close()
    cached_status = post_raw(saved_attempt)
    unknown_cid = call_id + "_inflight_unknown"
    unknown_key = hashlib.sha256(unknown_cid.encode("utf-8")).hexdigest()
    obs_p = root / "observations" / (call_key + ".json")
    if obs_p.exists():
        orig_obs = json.loads(obs_p.read_text(encoding="utf-8"))
        orig_obs["callId"] = unknown_cid
        u_obs_p = root / "observations" / (unknown_key + ".json")
        u_obs_p.write_bytes(json.dumps(orig_obs, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        os.chmod(u_obs_p, 0o400)
    parsed_att = json.loads(saved_attempt.decode("utf-8"))
    parsed_att["rpcId"] = 99991
    parsed_att["callId"] = unknown_cid
    u_body = json.dumps(parsed_att, separators=(",", ":"), sort_keys=True).encode("utf-8")
    u_att_p = root / "tool-attempts" / (unknown_key + ".attempt.json")
    u_att_p.write_bytes(u_body)
    os.chmod(u_att_p, 0o600)
    inflight_status = post_raw(u_body)
    print(json.dumps({"cachedReplayStatus": cached_status, "inflightDuplicateStatus": inflight_status}))
elif op == "cleanup_roots":
    import shutil
    prefix = req["allowedPrefix"]
    removed = 0
    for r_str in req.get("roots") or []:
        if not isinstance(r_str, str) or not r_str.startswith(prefix):
            continue
        rp = pathlib.Path(r_str)
        if rp.exists() and not rp.is_symlink():
            shutil.rmtree(rp, ignore_errors=True)
            removed += 1
        lock_p = rp.parent / ("." + rp.name + ".create.lock")
        if lock_p.exists() and not lock_p.is_symlink():
            try:
                lock_p.unlink()
            except OSError:
                pass
    print(json.dumps({"removed": removed}))
else:
    raise ValueError("unknown op " + str(op))
`

export function createTaskFsClient(params: {
  sandbox: string
  sshUser: string
  liveCfg?: LiveNodeConfig
}): TaskFsClient {
  const { sandbox, sshUser, liveCfg } = params
  const adminControlSocketPath = join(sandbox, 'admin-ssh-%C')
  const buildAdminSshCmd = (rawCmd: string): string =>
    rawCmd.startsWith('ssh ')
      ? `ssh -o ControlMaster=auto -o ControlPersist=900 -o ControlPath=${JSON.stringify(adminControlSocketPath)} ${rawCmd.slice(4)}`
      : rawCmd

  const runRemoteFsOp = async (payload: Record<string, unknown>): Promise<any> => {
    assert.ok(liveCfg, 'runRemoteFsOp requires liveCfg')
    const runAs = liveCfg.adminRunAsUserPrefix ?? `runuser -u ${sshUser} --`
    const pyB64 = Buffer.from(REMOTE_FS_HELPER_PY, 'utf8').toString('base64')
    const remoteCmd = `${runAs} /usr/bin/python3 -I -B -c "import base64; exec(base64.b64decode('${pyB64}').decode('utf-8'))"`
    const childPromise = execFileAsync(
      '/bin/bash',
      ['-c', `${buildAdminSshCmd(liveCfg.adminSshCmd)} ${JSON.stringify(remoteCmd)}`],
      { maxBuffer: 8 * 1024 * 1024, timeout: 30_000 },
    )
    const child = (childPromise as any).child as ChildProcess | undefined
    child?.stdin?.end(`${JSON.stringify(payload)}\n`)
    const { stdout } = await childPromise
    const lastLine = stdout.trim().split('\n').at(-1) ?? '{}'
    return JSON.parse(lastLine)
  }

  const readTaskFileBytes = async (taskRoot: string, relPath: string): Promise<Buffer> => {
    if (taskRoot.startsWith('/tmp/oc-drvtest-')) {
      return readFileSync(join(taskRoot, relPath))
    }
    const res = await runRemoteFsOp({ op: 'read', root: taskRoot, rel: relPath })
    return Buffer.from(String(res.b64), 'base64')
  }

  return {
    warmup: async () => {
      if (liveCfg) {
        await runRemoteFsOp({ op: 'exists', root: `/home/${sshUser}`, rel: '' })
      }
    },
    taskFileExists: async (taskRoot: string, relPath = ''): Promise<boolean> => {
      if (taskRoot.startsWith('/tmp/oc-drvtest-')) {
        return existsSync(relPath ? join(taskRoot, relPath) : taskRoot)
      }
      const res = await runRemoteFsOp({ op: 'exists', root: taskRoot, rel: relPath })
      return Boolean(res.exists)
    },
    readTaskFileBytes,
    readTaskFileUtf8: async (taskRoot: string, relPath: string): Promise<string> =>
      (await readTaskFileBytes(taskRoot, relPath)).toString('utf8'),
    writeTaskFileBytes: async (
      taskRoot: string,
      relPath: string,
      data: Buffer,
      fileMode = 0o600,
    ): Promise<void> => {
      if (taskRoot.startsWith('/tmp/oc-drvtest-')) {
        const full = join(taskRoot, relPath)
        mkdirSync(join(full, '..'), { recursive: true, mode: 0o700 })
        writeFileSync(full, data, { mode: fileMode })
        return
      }
      await runRemoteFsOp({
        op: 'write',
        root: taskRoot,
        rel: relPath,
        b64: data.toString('base64'),
        mode: fileMode,
      })
    },
    postTaskToolSockRoundtrip: async (
      taskRoot: string,
      payloadBytes: Buffer,
    ): Promise<{ status: number; body: string }> => {
      if (taskRoot.startsWith('/tmp/oc-drvtest-')) {
        return await postLocalUnixRoundtrip(join(taskRoot, 'tool.sock'), payloadBytes)
      }
      const res = await runRemoteFsOp({
        op: 'roundtrip',
        root: taskRoot,
        b64: payloadBytes.toString('base64'),
      })
      if (res.status === -1) {
        throw new Error(`ENOENT_OR_ECONNREFUSED:${String(res.error ?? '')}`)
      }
      return { status: Number(res.status), body: String(res.body ?? '') }
    },
    verifyTaskWalReplay: async (
      taskRoot: string,
      callId: string,
    ): Promise<{ cachedReplayStatus: number; inflightDuplicateStatus: number }> => {
      if (taskRoot.startsWith('/tmp/oc-drvtest-')) {
        const callKey = createHash('sha256').update(callId).digest('hex')
        const attemptRel = `tool-attempts/${callKey}.attempt.json`
        const resultRel = `tool-attempts/${callKey}.result.json`
        const deadline = Date.now() + 15_000
        while (!existsSync(join(taskRoot, resultRel)) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20))
        }
        const savedAttemptBytes = readFileSync(join(taskRoot, attemptRel))
        const replayRes = await postLocalUnixRoundtrip(
          join(taskRoot, 'tool.sock'),
          savedAttemptBytes,
        )
        const unknownCallId = `${callId}_inflight_unknown`
        const unknownKey = createHash('sha256').update(unknownCallId).digest('hex')
        const obsPath = join(taskRoot, 'observations', `${callKey}.json`)
        if (existsSync(obsPath)) {
          const origObs = JSON.parse(readFileSync(obsPath, 'utf8')) as Record<string, unknown>
          writeFileSync(
            join(taskRoot, 'observations', `${unknownKey}.json`),
            remoteCanonicalJson({ ...origObs, callId: unknownCallId }),
            { mode: 0o400 },
          )
        }
        const parsedAttempt = JSON.parse(savedAttemptBytes.toString('utf8')) as Record<
          string,
          unknown
        >
        const unknownBody = Buffer.from(
          remoteCanonicalJson({ ...parsedAttempt, rpcId: 99991, callId: unknownCallId }),
          'utf8',
        )
        writeFileSync(join(taskRoot, 'tool-attempts', `${unknownKey}.attempt.json`), unknownBody, {
          mode: 0o600,
        })
        const dupRes = await postLocalUnixRoundtrip(join(taskRoot, 'tool.sock'), unknownBody)
        return {
          cachedReplayStatus: replayRes.status,
          inflightDuplicateStatus: dupRes.status,
        }
      }
      const res = await runRemoteFsOp({
        op: 'wal_check',
        root: taskRoot,
        callId,
      })
      return {
        cachedReplayStatus: Number(res.cachedReplayStatus ?? 0),
        inflightDuplicateStatus: Number(res.inflightDuplicateStatus ?? 0),
      }
    },
    cleanupRemoteRoots: async (roots: ReadonlySet<string>) => {
      if (!liveCfg || roots.size === 0) return
      await Promise.allSettled([
        runRemoteFsOp({
          op: 'cleanup_roots',
          root: `/home/${sshUser}`,
          allowedPrefix: `/home/${sshUser}/oc-remotedrv-`,
          roots: [...roots],
        }),
      ])
    },
    closeAdminSsh: async () => {
      if (!liveCfg?.adminSshCmd.startsWith('ssh ')) return
      await Promise.allSettled([
        execFileAsync('/bin/bash', [
          '-c',
          `ssh -O exit -o ControlPath=${JSON.stringify(adminControlSocketPath)} ${liveCfg.adminSshCmd.slice(4)} >/dev/null 2>&1 || true`,
        ]),
      ])
    },
  }
}
