/**
 * Swarm 蜂群操控指令、安全会话路由与高阶剧本库(OCV5-828 R2 · B5 + B8 闭环)。
 *
 * 能力与安全红线:
 *   1. 互斥锁串行化追加(`withSwarmBoardLock`):对 `board.jsonl` 读序号+追加采用同目录
 *      `O_CREAT | O_EXCL | O_NOFOLLOW` 独占锁文件与目录 dev/ino 校验,防止并发指令序号撞车;
 *   2. 诚实单点终止协议(B8):`terminateSwarmMember` 绝不绕过原生执行器无条件覆写 `members.json`
 *      伪装成 `killed`!而是向 `board.jsonl` 发送结构化 `@coordinator [control:kill]` 终止请求,
 *      明确区分 `status: 'requested'`(已提交控制请求)、`'confirmed'`(经权威执行器确认停止)
 *      与 `'already_killed'`,且讨论板写入失败必须报错绝不吞错;
 *   3. 正式会话路由处理器(B5):导出 `handleSwarmCommandRoute` 对应
 *      `POST /api/sessions/:id/swarm/command`,强校验认证 uid 与 session 归属,绝不接受
 *      客户端自选 `brainDir` 路径;
 *   4. 内置 4 套科研/工程默认高阶剧本模板(并行实现+验收、多源文献深研+核验、架构深度体检、多方案评审)。
 */

import { SWARM_COMMAND_ROUTE_RE } from './contracts/containerRoutes.js'
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync,
  openSync, readFileSync, readSync, realpathSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  SWARM_MAX_POST_CHARS,
  type SwarmPlaybookCategory,
  type SwarmPlaybookId,
  extractSwarmMentions,
} from "@openclaude/protocol";
import { hasAuthoritativeCoordinatorRoster } from "./engine/antigravitySwarmCleanup.js";
import {
  createNativeSwarmWakeTarget,
  extractMemberConversationId,
  invokeSwarmWakeTarget,
  lookupActiveNativeSwarmWakeHandler,
  type SwarmWakeDeliveryStatus,
  type SwarmWakeOutcome,
  type SwarmWakeTargetContext,
  type SwarmWakeTargetHandler,
} from "./engine/nativeSwarmWake.js";
import {
  renderExpandedSwarmPlaybook,
  type SwarmPlaybookRuntimeMode,
} from "./engine/swarmPlaybookExpand.js";
import { appendBoardLineNoSymlink, formatBoardTimestamp } from "./remoteSwarmLocks.js";
import {
  discoverLatestSwarmDirectory, hasValidCoordinatorMemberStructure, isForkedWorkerGhostSwarm,
  listValidSwarmDirectories, resolveCoordinatorSwarmIdInBrain, type DiscoveredSwarmDirectory,
} from "./swarmDirDiscovery.js";
import { SWARM_FILE_LOCK_STALE_MS, withVerifiedSwarmFileMutex } from "./swarmFileMutex.js";
import {
  type InjectSwarmDirectiveResult,
  type InjectSwarmDirectiveSuccess,
  type SteerSessionIdempotencyScope,
  type StoredSteerBoardPost,
  type SwarmCommandErrorCode,
  type SwarmCommandFailure,
  extractSwarmSteerIdempotencyKey,
  finalizeSteerDirectiveDelivery,
  findExistingSteerPostByRequestId,
  lookupCommittedRouteSteerReceipt,
  normalizeSwarmIdempotencyKey,
  runSteerWithImmutableTargetBinding,
} from "./swarmSteerIdempotency.js";

export {
  createNativeSwarmWakeTarget,
  discoverLatestSwarmDirectory,
  hasValidCoordinatorMemberStructure,
  isForkedWorkerGhostSwarm,
  listValidSwarmDirectories,
  lookupActiveNativeSwarmWakeHandler,
  resolveCoordinatorSwarmIdInBrain,
};
export type {
  DiscoveredSwarmDirectory,
  SwarmPlaybookCategory,
  SwarmPlaybookId,
  SwarmPlaybookRuntimeMode,
  SwarmWakeDeliveryStatus,
  SwarmWakeOutcome,
  SwarmWakeTargetContext,
  SwarmWakeTargetHandler,
};

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEMBER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_MEMBERS_JSON_BYTES = 512 * 1024;
/** Generous hard ceiling for large swarm boards (64 MB) paired with O(1) tail seq scanning. */
const MAX_BOARD_SCAN_BYTES = 64 * 1024 * 1024;
/** Tail window scanned first when `board.jsonl` grows past 256 KB so large boards stay O(1). */
const BOARD_TAIL_SCAN_BYTES = 256 * 1024;
const MAX_COMMAND_BODY_BYTES = 32 * 1024;
const BOARD_LOCK_TIMEOUT_MS = 5_000;

export { SWARM_COMMAND_ROUTE_RE }

export type {
  InjectSwarmDirectiveResult,
  InjectSwarmDirectiveSuccess,
  SwarmCommandErrorCode,
  SwarmCommandFailure,
};

export interface InjectSwarmDirectiveOptions {
  brainDir: string;
  conversationId: string;
  /** 目标成员名(`coordinator` / 成员名 / `all`,带或不带 `@` 前缀均可)。 */
  target: string;
  /** 人工纠偏内容。 */
  message: string;
  /** 目标频道(默认 `main`)。 */
  channel?: string;
  /** 发送者标识(默认 `human`)。 */
  sender?: string;
  /** 控制事件类型(默认 `steer`,网关停滞告警传 `stall`)。 */
  controlKind?: string;
  /** 可选幂等去重键(`Idempotency-Key` / `idempotencyKey` / `requestId`)。 */
  idempotencyKey?: string;
  requestId?: string;
  /** 可选 HTTP 会话级不可变目标绑定作用域(`(userId, sessionId)`),防止跨 Swarm 重试重投。 */
  sessionIdempotencyScope?: SteerSessionIdempotencyScope;
  now?: number;
  /** 可选测试钩子:覆盖 `.board.lock` 异步等待上限(默认 5000ms)与过期阈值(默认 30000ms)。 */
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  /** 可选取消围栏:在获得文件锁后、真正写入 `board.jsonl` 前做最后一次校验,返回 true 时放弃写入并返回 `ABORTED`。 */
  shouldAbort?: () => boolean;
  /** 可选实时唤醒回调:讨论板追加成功后触发,异常会被安全捕获为 `board_only_unwoken` 而不破坏已落盘消息。 */
  wakeTarget?: SwarmWakeTargetHandler;
}

export interface TerminateSwarmMemberOptions {
  brainDir: string;
  conversationId: string;
  memberName: string;
  reason?: string;
  sender?: string;
  now?: number;
  /** 可选权威执行器回执回调:仅当真实会话执行器确认目标实例已停止并返回 `true` 时,才返回 `status: 'confirmed'`;否则诚实返回 `status: 'requested'`。 */
  confirmByExecutor?: (memberName: string, reason: string) => boolean | Promise<boolean>;
  /** 可选测试钩子:覆盖 `.board.lock` 异步等待上限(默认 5000ms)与过期阈值(默认 30000ms)。 */
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  /** 可选实时唤醒回调:通知写入讨论板后触发,用于唤醒 coordinator 或诚实回传 `board_only_unwoken`。 */
  wakeTarget?: SwarmWakeTargetHandler;
}

export type TerminateSwarmStatus = "requested" | "confirmed" | "already_killed";

export interface TerminateSwarmMemberSuccess {
  ok: true;
  status: TerminateSwarmStatus;
  memberName: string;
  alreadyKilled: boolean;
  noticeSeq?: number;
  time: string;
  wakeDelivery?: SwarmWakeDeliveryStatus;
  wakeDetail?: string;
}

export type TerminateSwarmMemberResult = TerminateSwarmMemberSuccess | SwarmCommandFailure;

interface RawRosterRecord {
  title?: unknown;
  members?: Record<string, Record<string, unknown>>;
  channels?: unknown;
  [k: string]: unknown;
}

interface VerifiedSwarmDir {
  conversationId: string;
  swarmDir: string;
  realBrainDir: string;
  dev: number;
  ino: number;
}

function resolveSafeSwarmDir(
  brainDir: string,
  conversationId: string,
): { ok: true; dir: VerifiedSwarmDir } | SwarmCommandFailure {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return { ok: false, code: "INVALID_CONVERSATION_ID", error: "invalid swarm conversationId" };
  }
  try {
    const rootStat = lstatSync(brainDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "brainDir must be a real directory" };
    }
    const realBrainDir = realpathSync(brainDir);
    const segments = [conversationId, ".system_generated", "swarm"];
    let cur = brainDir;
    let lastStat = rootStat;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { ok: false, code: "SYMLINK_REJECTED", error: `symlink rejected at ${seg}` };
      }
      if (!st.isDirectory()) {
        return { ok: false, code: "SWARM_NOT_FOUND", error: "swarm directory not found" };
      }
      lastStat = st;
    }
    const realSwarmDir = realpathSync(cur);
    const prefix = realBrainDir.endsWith(path.sep) ? realBrainDir : `${realBrainDir}${path.sep}`;
    if (!realSwarmDir.startsWith(prefix)) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "swarm directory escapes brainDir" };
    }
    return {
      ok: true,
      dir: { conversationId, swarmDir: realSwarmDir, realBrainDir, dev: lastStat.dev, ino: lastStat.ino },
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, code: "SWARM_NOT_FOUND", error: "active swarm directory not found" };
    }
    return { ok: false, code: "IO_FAILED", error: `cannot inspect swarm directory: ${(err as Error).message}` };
  }
}

async function resolveNonGhostSwarmDir(
  brainDir: string,
  conversationId: string,
): Promise<{ ok: true; dir: VerifiedSwarmDir } | SwarmCommandFailure> {
  const dirRes = resolveSafeSwarmDir(brainDir, conversationId);
  if (!dirRes.ok) return dirRes;
  if (await isForkedWorkerGhostSwarm(brainDir, conversationId)) {
    return { ok: false, code: "SWARM_NOT_FOUND", error: "forked worker ghost swarm directory rejected" };
  }
  return dirRes;
}

function assertSwarmDirIdentity(dir: VerifiedSwarmDir): SwarmCommandFailure | null {
  try {
    const st = lstatSync(dir.swarmDir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== dir.dev || st.ino !== dir.ino) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "swarm directory identity changed" };
    }
    return null;
  } catch {
    return { ok: false, code: "SWARM_NOT_FOUND", error: "swarm directory disappeared" };
  }
}

/**
 * 复用全网关唯一的 `.board.lock` 持有者校验 + 心跳续租互斥实现 (`swarmFileMutex.ts`),
 * 保证慢盘幂等扫描期间不会被其他进程按 mtime 误判过期夺锁,释放时严格核对锁 `(dev, ino)` 身份。
 */
async function withSwarmBoardLock<T>(
  dir: VerifiedSwarmDir,
  _now: number,
  fn: () => T | SwarmCommandFailure | Promise<T | SwarmCommandFailure>,
  lockTimeoutMs: number = BOARD_LOCK_TIMEOUT_MS,
  lockStaleMs: number = SWARM_FILE_LOCK_STALE_MS,
): Promise<T | SwarmCommandFailure> {
  try {
    return await withVerifiedSwarmFileMutex(
      {
        swarmDir: dir.swarmDir,
        lockFileName: ".board.lock",
        symlinkErrorCode: "SWARM_BOARD_SYMLINK_REJECTED",
        timeoutErrorCode: "SWARM_BOARD_LOCK_TIMEOUT",
        maxWaitMs: lockTimeoutMs,
        staleMs: lockStaleMs,
        beforeAcquire: () => {
          const err = assertSwarmDirIdentity(dir);
          if (err) throw err;
        },
        afterAcquire: () => {
          const err = assertSwarmDirIdentity(dir);
          if (err) throw err;
        },
      },
      fn,
    );
  } catch (err: unknown) {
    if (err && typeof err === "object" && "ok" in err && (err as { ok?: unknown }).ok === false) {
      return err as SwarmCommandFailure;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "SWARM_BOARD_SYMLINK_REJECTED") {
      return { ok: false, code: "SYMLINK_REJECTED", error: "board lock symlink rejected" };
    }
    if (msg === "SWARM_BOARD_LOCK_TIMEOUT") {
      return { ok: false, code: "LOCK_CONTENTION", error: "swarm board lock busy; retry shortly" };
    }
    return { ok: false, code: "IO_FAILED", error: `cannot acquire board lock: ${msg}` };
  }
}

function readRosterSafe(
  dir: VerifiedSwarmDir,
): { ok: true; membersPath: string; roster: RawRosterRecord } | SwarmCommandFailure {
  const idErr = assertSwarmDirIdentity(dir);
  if (idErr) return idErr;
  const membersPath = path.join(dir.swarmDir, "members.json");
  let fd: number | null = null;
  try {
    const lst = lstatSync(membersPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "members.json must be a regular file" };
    }
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(membersPath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "members.json changed during open" };
    }
    if (fst.size <= 0 || fst.size > MAX_MEMBERS_JSON_BYTES) {
      return { ok: false, code: "IO_FAILED", error: "members.json size out of bounds" };
    }
    const raw = readFileSync(fd, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "IO_FAILED", error: "members.json is not a JSON object" };
    }
    if (!hasAuthoritativeCoordinatorRoster(dir.conversationId, parsed as Record<string, unknown>)) {
      return { ok: false, code: "SWARM_NOT_FOUND", error: "inconsistent or ghost swarm roster rejected" };
    }
    return { ok: true, membersPath, roster: parsed as RawRosterRecord };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, code: "SWARM_NOT_FOUND", error: "members.json not found" };
    }
    if (code === "ELOOP") {
      return { ok: false, code: "SYMLINK_REJECTED", error: "members.json symlink rejected" };
    }
    return { ok: false, code: "IO_FAILED", error: `cannot read members.json: ${(err as Error).message}` };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseHeadSeqFromText(text: string, allowLineCountFallback: boolean): number {
  let headSeq = 0;
  let lineCount = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    lineCount += 1;
    try {
      const obj = JSON.parse(trimmed) as { seq?: unknown };
      if (typeof obj?.seq === "number" && Number.isFinite(obj.seq) && obj.seq > 0) {
        headSeq = Math.max(headSeq, Math.floor(obj.seq));
      } else if (allowLineCountFallback) {
        headSeq = Math.max(headSeq, lineCount);
      }
    } catch {
      if (allowLineCountFallback) {
        headSeq = Math.max(headSeq, lineCount);
      }
    }
  }
  return headSeq;
}

function readBoardHeadSeq(boardPath: string): { ok: true; headSeq: number } | SwarmCommandFailure {
  let fd: number | null = null;
  try {
    const lst = lstatSync(boardPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, code: "SYMLINK_REJECTED", error: "board.jsonl must be a regular file" };
    }
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(boardPath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size > MAX_BOARD_SCAN_BYTES) {
      return { ok: false, code: "IO_FAILED", error: "board.jsonl invalid or exceeds scan cap" };
    }
    if (fst.size === 0) return { ok: true, headSeq: 0 };
    if (fst.size > BOARD_TAIL_SCAN_BYTES) {
      const tailSize = Math.min(fst.size, BOARD_TAIL_SCAN_BYTES);
      const startOffset = fst.size - tailSize;
      const buf = Buffer.allocUnsafe(tailSize);
      let readTotal = 0;
      while (readTotal < tailSize) {
        const n = readSync(fd, buf, readTotal, tailSize - readTotal, startOffset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const rawTail = buf.subarray(0, readTotal).toString("utf8");
      const firstNl = rawTail.indexOf("\n");
      const completeTail = firstNl >= 0 ? rawTail.slice(firstNl + 1) : "";
      const tailSeq = parseHeadSeqFromText(completeTail, false);
      if (tailSeq > 0) {
        return { ok: true, headSeq: tailSeq };
      }
    }
    const text = readFileSync(fd, "utf8");
    return { ok: true, headSeq: parseHeadSeqFromText(text, true) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { ok: true, headSeq: 0 };
    if (code === "ELOOP") {
      return { ok: false, code: "SYMLINK_REJECTED", error: "board.jsonl symlink rejected" };
    }
    return { ok: false, code: "IO_FAILED", error: `cannot read board.jsonl: ${(err as Error).message}` };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

async function appendBoardPostLocked(
  dir: VerifiedSwarmDir,
  now: number,
  post: { agent: string; channel: string; text: string; time: string; control?: Record<string, unknown>; requestId?: string },
  lockTimeoutMs?: number,
  shouldAbort?: () => boolean,
  lockStaleMs?: number,
): Promise<{ ok: true; seq: number; deduplicated?: boolean; requestId?: string; existingPost?: StoredSteerBoardPost } | SwarmCommandFailure> {
  if (shouldAbort?.()) {
    return { ok: false, code: "ABORTED", error: "directive cancelled before commit" };
  }
  const reqKey = normalizeSwarmIdempotencyKey(post.requestId);
  return withSwarmBoardLock(
    dir,
    now,
    async () => {
      if (shouldAbort?.()) return { ok: false, code: "ABORTED", error: "directive cancelled before commit" };
      const freshRoster = readRosterSafe(dir);
      if (!freshRoster.ok) return freshRoster;
      const boardPath = path.join(dir.swarmDir, "board.jsonl");
      if (reqKey) {
        const existing = await findExistingSteerPostByRequestId(boardPath, reqKey, post.agent);
        if (existing) return { ok: true, seq: existing.seq, deduplicated: true, requestId: reqKey, existingPost: existing };
      }
      const seqRes = readBoardHeadSeq(boardPath);
      if (!seqRes.ok) return seqRes;
      const nextSeq = seqRes.headSeq + 1;
      const line = `${JSON.stringify({
        seq: nextSeq,
        agent: post.agent,
        channel: post.channel,
        text: post.text,
        time: post.time,
        ...(post.control ? { control: post.control } : {}),
        ...(reqKey ? { request_id: reqKey } : {}),
      })}\n`;

      try {
        appendBoardLineNoSymlink(dir.swarmDir, line);
        return { ok: true, seq: nextSeq, ...(reqKey ? { requestId: reqKey } : {}) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "SWARM_BOARD_SYMLINK_REJECTED" || (err as NodeJS.ErrnoException | null)?.code === "ELOOP") {
          return { ok: false, code: "SYMLINK_REJECTED", error: "board.jsonl symlink rejected" };
        }
        return { ok: false, code: "IO_FAILED", error: `failed to append board.jsonl: ${msg}` };
      }
    },
    lockTimeoutMs,
    lockStaleMs,
  );
}

function normalizeTargetName(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

function formatDirectedSwarmText(target: string, rawMsg: string): string {
  if (extractSwarmMentions(rawMsg).includes(target.toLowerCase())) return rawMsg;
  const sep = /^[ \t>]*(`{3,}|~{3,})/.test(rawMsg) ? "\n" : " ";
  return `@${target}${sep}${rawMsg}`;
}

async function prepareTargetSwarmForSteer(
  opts: InjectSwarmDirectiveOptions,
  target: string,
  agent: string,
  channel: string,
  fullText: string,
  time: string,
  controlKind: string,
  reqKey: string | undefined,
  now: number,
): Promise<
  | {
      ok: true;
      conversationId: string;
      swarmDir: string;
      commitAndDeliver: () => Promise<InjectSwarmDirectiveResult>;
    }
  | { ok: false; failure: InjectSwarmDirectiveResult }
> {
  const dirRes = await resolveNonGhostSwarmDir(opts.brainDir, opts.conversationId);
  if (!dirRes.ok) return { ok: false, failure: dirRes };
  const rosterRes = readRosterSafe(dirRes.dir);
  if (!rosterRes.ok) return { ok: false, failure: rosterRes };
  const members =
    rosterRes.roster.members && typeof rosterRes.roster.members === "object"
      ? rosterRes.roster.members
      : {};
  if (target.toLowerCase() !== "all") {
    const entry = members[target];
    if (!entry && target.toLowerCase() !== "coordinator") {
      return {
        ok: false,
        failure: { ok: false, code: "MEMBER_NOT_FOUND", error: `member "${target}" is not registered in this swarm` },
      };
    }
    if (entry && entry.killed === true) {
      return {
        ok: false,
        failure: { ok: false, code: "MEMBER_ALREADY_KILLED", error: `member "${target}" has already been terminated` },
      };
    }
  }
  return {
    ok: true,
    conversationId: dirRes.dir.conversationId,
    swarmDir: dirRes.dir.swarmDir,
    commitAndDeliver: async () => {
      const appended = await appendBoardPostLocked(
        dirRes.dir, now,
        { agent, channel, text: fullText, time, control: { kind: controlKind, target }, requestId: reqKey },
        opts.lockTimeoutMs, opts.shouldAbort, opts.lockStaleMs,
      );
      if (!appended.ok) return appended;
      return finalizeSteerDirectiveDelivery({
        swarmDir: dirRes.dir.swarmDir, target, channel, agent, fullText, time, controlKind,
        targetConversationId: extractMemberConversationId(members, target), wakeTarget: opts.wakeTarget, appended,
      });
    },
  };
}

/**
 * 向活跃 Swarm board 注入人工纠偏指令(`@coordinator` / `@member` / `@all`)。
 */
export async function injectSwarmDirective(
  opts: InjectSwarmDirectiveOptions,
): Promise<InjectSwarmDirectiveResult> {
  const target = normalizeTargetName(opts.target);
  if (!target || !SAFE_MEMBER_NAME_RE.test(target)) {
    return { ok: false, code: "INVALID_TARGET", error: "invalid target member name" };
  }
  const rawMsg = typeof opts.message === "string" ? opts.message.trim() : "";
  if (!rawMsg) {
    return { ok: false, code: "INVALID_MESSAGE", error: "directive message cannot be empty" };
  }
  const channel = (opts.channel ?? "main").trim() || "main";
  if (!SAFE_CHANNEL_RE.test(channel)) {
    return { ok: false, code: "INVALID_TARGET", error: "invalid channel name" };
  }
  const agent = (opts.sender ?? "human").trim() || "human";

  const fullText = formatDirectedSwarmText(target, rawMsg);
  if (fullText.length > SWARM_MAX_POST_CHARS) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      error: `directive exceeds ${SWARM_MAX_POST_CHARS} characters`,
    };
  }

  const now = opts.now ?? Date.now();
  const time = formatBoardTimestamp(new Date(now));
  const controlKind = (opts.controlKind ?? "steer").trim() || "steer";
  const reqKey = extractSwarmSteerIdempotencyKey({ idempotencyKey: opts.idempotencyKey, requestId: opts.requestId });

  return runSteerWithImmutableTargetBinding({
    brainDir: opts.brainDir,
    currentConversationId: opts.conversationId,
    sessionScope: opts.sessionIdempotencyScope,
    sender: agent,
    requestId: reqKey,
    target,
    fallbackTime: time,
    prepareTarget: () =>
      prepareTargetSwarmForSteer(opts, target, agent, channel, fullText, time, controlKind, reqKey, now),
  });
}

/**
 * 安全单点终止单个 Swarm 成员(B8 诚实状态协议):
 *   - 严禁终止 `coordinator`;
 *   - 绝不绕过权威执行器直接覆写 `members.json` 伪装成已停止;
 *   - 在独占锁保护下向 `board.jsonl` 追加 `@coordinator` 结构化终止控制请求;
 *   - 若讨论板写入失败直接返回 `{ ok: false }` 绝不吞错;
 *   - 仅当 `confirmByExecutor` 真实确认目标实例停止时返 `status: 'confirmed'`,
 *     否则诚实返回 `status: 'requested'` 等待 coordinator/执行器执行 `swarm{action:"kill"}`。
 */
export async function terminateSwarmMember(
  opts: TerminateSwarmMemberOptions,
): Promise<TerminateSwarmMemberResult> {
  const memberName = normalizeTargetName(opts.memberName);
  if (!memberName || !SAFE_MEMBER_NAME_RE.test(memberName)) {
    return { ok: false, code: "INVALID_TARGET", error: "invalid member name" };
  }
  if (memberName.toLowerCase() === "coordinator") {
    return {
      ok: false,
      code: "CANNOT_KILL_COORDINATOR",
      error: "refusing single-member termination of coordinator",
    };
  }

  const dirRes = await resolveNonGhostSwarmDir(opts.brainDir, opts.conversationId);
  if (!dirRes.ok) return dirRes;

  const rosterRes = readRosterSafe(dirRes.dir);
  if (!rosterRes.ok) return rosterRes;

  const members = rosterRes.roster.members;
  if (!members || typeof members !== "object" || !members[memberName]) {
    return {
      ok: false,
      code: "MEMBER_NOT_FOUND",
      error: `member "${memberName}" not found in swarm roster`,
    };
  }

  const entry = members[memberName]!;
  if (String(entry.role ?? "").toLowerCase() === "coordinator") {
    return {
      ok: false,
      code: "CANNOT_KILL_COORDINATOR",
      error: "refusing single-member termination of coordinator role",
    };
  }

  const now = opts.now ?? Date.now();
  const time = new Date(now).toISOString();
  if (entry.killed === true) {
    return { ok: true, status: "already_killed", memberName, alreadyKilled: true, time };
  }

  const sender = (opts.sender ?? "human").trim() || "human";
  const reason = (opts.reason ?? "operator requested single-member stop").trim().slice(0, 240);

  const confirmed = opts.confirmByExecutor
    ? Boolean(await opts.confirmByExecutor(memberName, reason))
    : false;
  const noticeText = confirmed
    ? `@coordinator [control:kill:confirmed] 已确认单点终止成员 @${memberName}（原因：${reason}）。请评估是否需要重新分派未完成工作。`
    : `@coordinator [control:kill:requested] 人工请求单点终止成员 @${memberName}（原因：${reason}）。请调用 swarm{action:"kill", name:"${memberName}"} 安全回收并确认状态。`;

  const appended = await appendBoardPostLocked(
    dirRes.dir, now,
    {
      agent: sender, channel: "main", text: noticeText, time,
      control: { kind: "terminate", action: "kill", target: memberName, status: confirmed ? "confirmed" : "requested", reason },
    },
    opts.lockTimeoutMs,
    undefined,
    opts.lockStaleMs,
  );
  if (!appended.ok) return appended;
  const wake = await invokeSwarmWakeTarget(opts.wakeTarget, {
    target: "coordinator", seq: appended.seq, channel: "main", text: noticeText, controlKind: "terminate",
    targetConversationId: extractMemberConversationId(members, "coordinator"),
  });
  return { ok: true, status: confirmed ? "confirmed" : "requested", memberName, alreadyKilled: false, noticeSeq: appended.seq, time, ...wake };
}

import { getSwarmPlaybook, type SwarmPlaybookRoleSpec, type SwarmPlaybookTemplate } from './contracts/swarmPlaybooks.js'
export {
  getSwarmPlaybook, listSwarmPlaybooks, SWARM_PLAYBOOK_TEMPLATES,
  type SwarmPlaybookRoleSpec, type SwarmPlaybookTemplate,
} from './contracts/swarmPlaybooks.js'

export interface ExpandSwarmPlaybookOptions {
  constraints?: readonly string[];
  extraContext?: string;
  runtimeMode?: SwarmPlaybookRuntimeMode;
}

export interface ExpandedSwarmPlaybook {
  template: SwarmPlaybookTemplate;
  task: string;
  roles: readonly SwarmPlaybookRoleSpec[];
  channels: readonly { name: string; topic: string }[];
  kickoffBoardMessage: string;
  prompt: string;
}

/** 将指定高阶剧本模板与具体任务展开为可执行 Swarm 启动提示与首条讨论板指引。 */
export function expandSwarmPlaybook(
  idOrAlias: string,
  task: string,
  opts: ExpandSwarmPlaybookOptions = {},
): ExpandedSwarmPlaybook | null {
  const template = getSwarmPlaybook(idOrAlias);
  return template ? renderExpandedSwarmPlaybook(template, task, opts) : null;
}

// ── 操作员斜杠控制命令解析 ────────────────────────────────────────────────────

export type ParsedSwarmControlCommand =
  | { kind: "steer"; target: string; message: string }
  | { kind: "kill"; memberName: string; reason?: string }
  | { kind: "playbook"; templateId: string; task: string };

/**
 * 解析操作员 Swarm 控制命令:
 *   - `/swarm-steer @worker <纠偏内容>`
 *   - `/swarm-kill <memberName> [原因]`
 *   - `/swarm-playbook <templateId|中文名> <任务说明>`
 */
export function parseSwarmControlCommand(raw: string): ParsedSwarmControlCommand | null {
  const trimmed = raw.trim();
  const steer = /^\/swarm-steer\s+(@?[A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+([\s\S]+)$/i.exec(trimmed);
  if (steer) {
    return {
      kind: "steer",
      target: normalizeTargetName(steer[1]!),
      message: steer[2]!.trim(),
    };
  }
  const kill = /^\/swarm-kill\s+(@?[A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (kill) {
    const reason = kill[2]?.trim();
    return {
      kind: "kill",
      memberName: normalizeTargetName(kill[1]!),
      ...(reason ? { reason } : {}),
    };
  }
  const playbook = /^\/swarm-playbook\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed);
  if (playbook) {
    return {
      kind: "playbook",
      templateId: playbook[1]!.trim(),
      task: playbook[2]!.trim(),
    };
  }
  return null;
}

// ── 正式 HTTP 路由处理器: POST /api/sessions/:id/swarm/command (B5) ───────────

export interface ResolvedSessionSwarmTarget {
  brainDir: string;
  conversationId: string;
  confirmByExecutor?: (memberName: string, reason: string) => boolean;
  wakeTarget?: SwarmWakeTargetHandler;
}

export interface SwarmCommandRouteDeps {
  /** 认证调用方并返回唯一 `userId`(认证失败返回 null → 401)。 */
  authenticate: (req: IncomingMessage) => Promise<{ id: string } | null>;
  /**
   * 校验 `sessionId` 归属于 `userId` 并返回服务端持有的 `{ brainDir, conversationId }`。
   * 绝不接受客户端传入任意 `brainDir`!
   * 返回 `null` → 404,返回 `'forbidden'` → 403。
   */
  resolveSessionSwarm: (
    userId: string,
    sessionId: string,
  ) => Promise<ResolvedSessionSwarmTarget | "forbidden" | null>;
  now?: () => number;
}

function sendRouteJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readCommandBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_COMMAND_BODY_BYTES) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return null;
  const parsed = JSON.parse(text) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function mapSwarmFailureStatus(code: SwarmCommandErrorCode): number {
  switch (code) {
    case "INVALID_CONVERSATION_ID":
    case "INVALID_TARGET":
    case "INVALID_MESSAGE":
      return 400;
    case "SYMLINK_REJECTED":
    case "CANNOT_KILL_COORDINATOR":
      return 403;
    case "SWARM_NOT_FOUND":
    case "MEMBER_NOT_FOUND":
      return 404;
    case "MEMBER_ALREADY_KILLED":
    case "LOCK_CONTENTION":
    case "ABORTED":
      return 409;
    default:
      return 500;
  }
}

async function normalizeResolvedRouteSwarm(
  rawTarget: ResolvedSessionSwarmTarget | null,
): Promise<ResolvedSessionSwarmTarget | null> {
  if (!rawTarget) return null;
  const effectiveConvId =
    (rawTarget.conversationId
      ? await resolveCoordinatorSwarmIdInBrain(rawTarget.brainDir, rawTarget.conversationId)
      : (await discoverLatestSwarmDirectory(rawTarget.brainDir))?.conversationId) ?? null;
  if (!effectiveConvId) return null;
  return effectiveConvId === rawTarget.conversationId
    ? rawTarget
    : { ...rawTarget, conversationId: effectiveConvId };
}

function parsePlaybookConstraints(body: Record<string, unknown>): string[] | undefined {
  return Array.isArray(body.constraints)
    ? body.constraints.filter((c): c is string => typeof c === "string")
    : undefined;
}
interface ExtractedRouteCommandFields {
  action: string;
  target: string;
  message: string;
  memberName: string;
  reason?: string;
  templateId: string;
  task: string;
}

function extractRouteCommandFields(
  body: Record<string, unknown>,
): { ok: true; fields: ExtractedRouteCommandFields } | { ok: false } {
  let action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  let target = typeof body.target === "string" ? body.target : "";
  let message = typeof body.message === "string" ? body.message : "";
  let memberName = typeof body.memberName === "string" ? body.memberName : target;
  let reason = typeof body.reason === "string" ? body.reason : undefined;
  let templateId = typeof body.templateId === "string" ? body.templateId : "";
  let task = typeof body.task === "string" ? body.task : "";

  if (!action && typeof body.command === "string") {
    const parsedCmd = parseSwarmControlCommand(body.command);
    if (!parsedCmd) return { ok: false };
    if (parsedCmd.kind === "steer") {
      action = "steer";
      target = parsedCmd.target;
      message = parsedCmd.message;
    } else if (parsedCmd.kind === "kill") {
      action = "kill";
      memberName = parsedCmd.memberName;
      reason = parsedCmd.reason;
    } else {
      action = "playbook";
      templateId = parsedCmd.templateId;
      task = parsedCmd.task;
    }
  }
  return { ok: true, fields: { action, target, message, memberName, reason, templateId, task } };
}

export async function handleSwarmCommandRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: SwarmCommandRouteDeps,
): Promise<void> {
  if (req.method !== "POST") {
    sendRouteJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "POST required" });
    return;
  }
  const user = await deps.authenticate(req);
  if (!user || !user.id) {
    sendRouteJson(res, 401, { ok: false, code: "UNAUTHORIZED", error: "authentication required" });
    return;
  }

  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  const match = SWARM_COMMAND_ROUTE_RE.exec(pathname);
  if (!match) {
    sendRouteJson(res, 404, { ok: false, code: "NOT_FOUND", error: "swarm command route not found" });
    return;
  }
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]!).trim();
  } catch {
    sendRouteJson(res, 400, { ok: false, code: "INVALID_SESSION_ID", error: "invalid session id encoding" });
    return;
  }
  if (!sessionId) {
    sendRouteJson(res, 400, { ok: false, code: "INVALID_SESSION_ID", error: "sessionId required" });
    return;
  }

  let body: Record<string, unknown> | null;
  try {
    body = await readCommandBody(req);
  } catch (err) {
    if ((err as Error).message === "BODY_TOO_LARGE") {
      sendRouteJson(res, 413, { ok: false, code: "BODY_TOO_LARGE", error: "command payload exceeds limit" });
      return;
    }
    sendRouteJson(res, 400, { ok: false, code: "INVALID_JSON", error: "invalid JSON body" });
    return;
  }
  if (!body) {
    sendRouteJson(res, 400, { ok: false, code: "INVALID_BODY", error: "JSON object body required" });
    return;
  }

  // 安全硬约束(B5):显式拒绝客户端自传 brainDir 试图越权访问服务器目录
  if ("brainDir" in body) {
    sendRouteJson(res, 400, { ok: false, code: "FORBIDDEN_FIELD", error: "client-supplied brainDir is not allowed" });
    return;
  }

  const extracted = extractRouteCommandFields(body);
  if (!extracted.ok) {
    sendRouteJson(res, 400, { ok: false, code: "INVALID_COMMAND", error: "unrecognized swarm control command" });
    return;
  }
  const { action, target, message, memberName, reason, templateId, task } = extracted.fields;

  const rawTargetSwarm = await deps.resolveSessionSwarm(user.id, sessionId);
  if (rawTargetSwarm === "forbidden") {
    sendRouteJson(res, 403, { ok: false, code: "FORBIDDEN", error: "session does not belong to user" });
    return;
  }
  const sender = `user:${user.id}`;
  const steerIdempKey = action === "steer" ? extractSwarmSteerIdempotencyKey(body, req.headers) : undefined;
  if (steerIdempKey) {
    const committedReplay = await lookupCommittedRouteSteerReceipt({ userId: user.id, sessionId }, sender, steerIdempKey);
    if (committedReplay) {
      sendRouteJson(res, 200, committedReplay);
      return;
    }
  }
  const targetSwarm = await normalizeResolvedRouteSwarm(rawTargetSwarm);
  if (!targetSwarm) {
    sendRouteJson(res, 404, { ok: false, code: "SWARM_NOT_FOUND", error: "no active swarm for session" });
    return;
  }

  const now = deps.now ? deps.now() : Date.now();
  if (action === "steer") {
    const result = await injectSwarmDirective({
      brainDir: targetSwarm.brainDir, conversationId: targetSwarm.conversationId, target, message,
      channel: typeof body.channel === "string" ? body.channel : undefined, sender, now, wakeTarget: targetSwarm.wakeTarget,
      idempotencyKey: steerIdempKey,
      sessionIdempotencyScope: { userId: user.id, sessionId },
    });
    sendRouteJson(res, result.ok ? 200 : mapSwarmFailureStatus(result.code), result);
    return;
  }

  if (action === "kill" || action === "terminate") {
    const result = await terminateSwarmMember({
      brainDir: targetSwarm.brainDir, conversationId: targetSwarm.conversationId, memberName, reason, sender, now,
      confirmByExecutor: targetSwarm.confirmByExecutor, wakeTarget: targetSwarm.wakeTarget,
    });
    sendRouteJson(res, result.ok ? 200 : mapSwarmFailureStatus(result.code), result);
    return;
  }

  if (action === "playbook") {
    const constraints = parsePlaybookConstraints(body);
    const expanded = expandSwarmPlaybook(templateId, task, { constraints });
    if (!expanded) {
      sendRouteJson(res, 400, { ok: false, code: "INVALID_PLAYBOOK", error: "unknown playbook template or empty task" });
      return;
    }
    const kickoff = body.postKickoff === true
      ? await injectSwarmDirective({
          brainDir: targetSwarm.brainDir, conversationId: targetSwarm.conversationId,
          target: "all", message: expanded.kickoffBoardMessage, sender, now, wakeTarget: targetSwarm.wakeTarget,
        })
      : undefined;
    sendRouteJson(res, 200, { ok: true, playbook: expanded, ...(kickoff ? { kickoff } : {}) });
    return;
  }

  sendRouteJson(res, 400, { ok: false, code: "INVALID_ACTION", error: "action must be steer, terminate/kill, or playbook" });
}
