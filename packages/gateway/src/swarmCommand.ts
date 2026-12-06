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

import {
  closeSync, constants as fsConstants, fstatSync, lstatSync,
  openSync, readFileSync, readSync, realpathSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  SWARM_MAX_POST_CHARS,
  type SwarmMemberRole,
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
  type SteerSessionIdempotencyScope,
  type StoredSteerBoardPost,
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

export const SWARM_COMMAND_ROUTE_RE = /^\/api\/sessions\/([^/]+)\/swarm\/command\/?$/;

export type SwarmCommandErrorCode =
  | "INVALID_CONVERSATION_ID"
  | "SWARM_NOT_FOUND"
  | "SYMLINK_REJECTED"
  | "INVALID_TARGET"
  | "INVALID_MESSAGE"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_ALREADY_KILLED"
  | "CANNOT_KILL_COORDINATOR"
  | "LOCK_CONTENTION"
  | "ABORTED"
  | "IO_FAILED";

export interface SwarmCommandFailure {
  ok: false;
  code: SwarmCommandErrorCode;
  error: string;
}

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

export interface InjectSwarmDirectiveSuccess {
  ok: true;
  seq: number;
  target: string;
  channel: string;
  agent: string;
  text: string;
  mentions: string[];
  time: string;
  requestId?: string;
  deduplicated?: boolean;
  wakeDelivery?: SwarmWakeDeliveryStatus;
  wakeDetail?: string;
}

export type InjectSwarmDirectiveResult = InjectSwarmDirectiveSuccess | SwarmCommandFailure;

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

// ── 高阶剧本库(8 套内置工程/科研/决策/产品默认模板) ───────────────────────────

export interface SwarmPlaybookRoleSpec {
  name: string;
  role: SwarmMemberRole;
  workspace: "inherit" | "share" | "branch";
  responsibility: string;
  readOnly?: boolean;
}

export interface SwarmPlaybookTemplate {
  id: SwarmPlaybookId;
  title: string;
  aliases: readonly string[];
  category: SwarmPlaybookCategory;
  summary: string;
  channels: readonly { name: string; topic: string }[];
  roles: readonly SwarmPlaybookRoleSpec[];
  workflow: readonly string[];
  guardrails: readonly string[];
}

export const SWARM_PLAYBOOK_TEMPLATES: readonly SwarmPlaybookTemplate[] = Object.freeze([
  {
    id: "parallel-impl-verify",
    title: "并行实现+验收",
    aliases: ["并行实现", "impl-verify", "parallel-impl", "并行开发验收"],
    category: "engineering",
    summary: "将功能拆分为零冲突文件所有权的并行开发切片，去中心化 P2P 交接，并配独立验收/预整合角色完成类型与单测闭环。",
    channels: [
      { name: "main", topic: "任务切分、接口契约、交付汇总与最终结论（禁过程刷屏）" },
      { name: "impl", topic: "各切片接口契约与并行实现进度（P2P 交接）" },
      { name: "verify", topic: "分支预合并、独立回归测试、边界审查与缺陷追踪" },
    ],
    roles: [
      { name: "coordinator", role: "coordinator", workspace: "inherit", responsibility: "仅做最小边界切分与接口契约约定即发车，不亲手编码/串行消化过程讨论；收尾终审预整合结果并统一 commit/push。" },
      { name: "worker-a", role: "worker", workspace: "share", responsibility: "负责核心模块切片 A 实现及对应单元测试，严禁越界修改他人文件；完工后在 #verify 直接 @verifier 交接并附贴号 #seq（勿 CC @coordinator）。" },
      { name: "worker-b", role: "worker", workspace: "share", responsibility: "负责外围/集成切片 B 实现及对应单元测试，严禁越界修改他人文件；完工后在 #verify 直接 @verifier 交接并附贴号 #seq（勿 CC @coordinator）。" },
      { name: "verifier", role: "verifier", workspace: "inherit", readOnly: true, responsibility: "独立只读复核代码差异、运行触碰范围目标单测与类型检查（多分支收口时可由 coordinator 另派 integrator 预合并后验收；仅做功能自测核验，不替代 T2 跨家族独立审计），发现阻断问题直接 @原作者 返修（限 1 轮复核收口），全绿后一次 @coordinator [done]。" },
    ],
    workflow: [
      "1. @coordinator 发布最小接口契约、零交集文件所有权清单与下游交接链至 @all（本地原生蜂群需复用已读上下文可传 fork:\"coordinator\"，远端蜂群用自包含 brief + 贴号 #seq）。",
      "2. @worker-a 与 @worker-b 在 #impl 独立 worktree 并行实现并自测（重探索可自带快档 helper），完成后直接 @verifier 交接（不抄送 @coordinator）。",
      "3. @verifier 独立跑触碰范围目标单测、类型检查与边界复核，发现阻断问题直接点名对应 @worker P2P 返修（限 1 轮复核收口）；多分支收口可派专职 @integrator 先预合并解冲突再验收。",
      "4. 验收全绿后由 @verifier（或 @integrator）一次性 @coordinator [done]（附贴号 #seq），@coordinator 终审合入、kill 成员、统一 push 并收口。",
    ],
    guardrails: [
      "严格文件所有权隔离，禁止两名写手编辑同一文件。",
      "去中心化 P2P 交接：@name 仅唤醒下一环节负责人，严禁将 @coordinator 当抄送（CC）；引用前文一律写贴号 #seq。",
      "验收员保持只读，不代改业务代码；发现缺陷必须由原作者修复并复测。",
    ],
  },
  {
    id: "multi-source-lit-verify",
    title: "多源文献深研+核验",
    aliases: ["文献深研", "lit-verify", "research-lit", "多源文献核验"],
    category: "research",
    summary: "多库并行检索、权威原文 Span 证据抽取与独立引用防幻觉核验（fail-closed）三段流水线。",
    channels: [
      { name: "main", topic: "研究问题定义、综述合成与最终交付" },
      { name: "search", topic: "OpenAlex / Crossref / arXiv / PubMed 多源去重检索" },
      { name: "evidence", topic: "原文 Span 定位、逐字 Quote 抽取与撤稿核验" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "拆解研究子问题、汇总已核验论断并起草带规范角标的研究报告。",
      },
      {
        name: "lit-scout",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "跨 OpenAlex / Crossref / arXiv / PubMed 检索去重，输出候选文献清单与 OA 链接。",
      },
      {
        name: "evidence-analyst",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "从已入库权威文档抽取 verbatim quote 与 spanId/页码证据链，不编造引文。",
      },
      {
        name: "fact-verifier",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立复核 DOI/arXiv 真实性、撤稿状态及论断对原文 span 的忠实度（fail-closed）。",
      },
    ],
    workflow: [
      "1. @coordinator 划定检索时间窗、关键词与核心研究问题。",
      "2. @lit-scout 完成多源检索与去重并导入文献库，交接 @evidence-analyst。",
      "3. @evidence-analyst 按原文 span 整理逐字证据表与正反方结论，交接 @fact-verifier。",
      "4. @fact-verifier 执行引用与撤稿核验，将未接地论断标为 unsupported/unchecked，交 @coordinator 终稿。",
    ],
    guardrails: [
      "遵循 quote-first 红线：所有关键定量论断必须绑定真实 docId + spanId。",
      "遇到撤稿或无法验证标识符的文献必须 fail-closed 标记，禁止静默通过。",
    ],
  },
  {
    id: "arch-deep-audit",
    title: "架构深度体检",
    aliases: ["架构体检", "arch-audit", "deep-audit", "架构审查"],
    category: "engineering",
    summary: "只读多维度并行体检：模块边界/债、安全鉴权/越界、性能热路径/内存泄漏三线审计并分级输出。",
    channels: [
      { name: "main", topic: "体检范围、P0/P1/P2 汇总与整改路线图" },
      { name: "audit", topic: "各维度取证路径、代码行号与交叉验证" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        readOnly: true,
        responsibility: "划定审计范围、合并去重三线发现、按 P0/P1/P2 严重度排序并给出可落地修复计划。",
      },
      {
        name: "boundary-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计包边界、循环依赖、大文件膨胀、契约漂移与向后兼容性。",
      },
      {
        name: "security-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计鉴权/租户隔离、路径越界与符号链接攻击、命令/SQL 注入与敏感信息泄漏。",
      },
      {
        name: "perf-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计事件循环阻塞、大文件全量读、缓存失效/泄漏、并发锁竞争与长尾超时。",
      },
    ],
    workflow: [
      "1. @coordinator 指定目标子系统、基线分支与重点风险假设。",
      "2. 三名审计员完全只读并行取证，每条发现必须附具体文件路径、行号与复现机理。",
      "3. 互审去重，剔除误报并确认严重度分级（P0 阻断 / P1 高危 / P2 改进）。",
      "4. @coordinator 输出结构化体检报告与分阶段整改清单。",
    ],
    guardrails: [
      "全员严格只读，体检期间不修改任何仓库源码。",
      "零猜测原则：每条缺陷必须有直接代码行号或实测证据支撑。",
    ],
  },
  {
    id: "multi-option-review",
    title: "多方案对抗与圆桌评审",
    aliases: ["方案评审", "多方案评审", "option-review", "rfc-review", "架构选型", "council", "圆桌评审"],
    category: "decision",
    summary: "稳健渐进派、架构重构派与红队反方独立盲答对抗，结合跨家族五段分歧对比产出量化决策矩阵与强制回滚预案。",
    channels: [
      { name: "main", topic: "决策背景、跨家族五段对比、量化决策矩阵与最终选型及回滚预案" },
      { name: "debate", topic: "双提案独立盲答与红队质询交锋" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        readOnly: true,
        responsibility: "定义评判维度与硬约束，主持双提案独立盲答与红队质询，按跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）收敛形成量化决策矩阵、最终推荐与强制回滚预案。",
      },
      {
        name: "proposer-conservative",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立盲答提出低风险、最小改动、高向后兼容性的渐进方案，给出工期、收益与灰度回滚步骤，首轮严禁参考另一提案。",
      },
      {
        name: "proposer-radical",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立盲答提出面向长期演进的根治/重构方案，量化架构红利、迁移成本与回退开关，首轮严禁参考另一提案。",
      },
      {
        name: "devil-advocate",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "担任红队反方与跨家族对比审查员：逐一拆解双提案的隐含假设、边界故障、运维与回滚成本，输出「共识/矛盾/部分覆盖/独有洞见/盲点」五段对比。",
      },
    ],
    workflow: [
      "1. @coordinator 发布问题背景、硬约束条件与评分维度（风险/工期/维护性/可回滚性），明确首轮双提案独立盲答规则。",
      "2. @proposer-conservative 与 @proposer-radical 并行开展双提案独立盲答防锚定（互不参考对方输出），各自给出方案架构、收益、风险与回退路径。",
      "3. @devil-advocate 针对双提案发起结构化红队质询，按跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）拆解分歧并指出最致命失效模式。",
      "4. @coordinator 综合五段对比与质询结果，产出量化决策矩阵、推荐选项、明确的不选理由与强制回滚预案（含触发阈值与可执行回退步骤）。",
    ],
    guardrails: [
      "双提案阶段强制独立盲答防锚定，严禁提前参考或照抄对方方案导致过早趋同。",
      "对比收敛必须完整覆盖跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点），严禁把矛盾分歧抹平成单一结论。",
      "全员严格只读，评审期间不修改仓库源码；最终推荐必须附带明确的不选理由与可验证的强制回滚预案。",
    ],
  },
  {
    id: "research-write-review-revise",
    title: "论文写作+盲审+批判修订",
    aliases: [
      "写审修",
      "write-review-revise",
      "论文盲审修订",
      "科研双版修订",
    ],
    category: "research",
    summary:
      "跨强模型主笔撰稿（metrics.json 单源绑定 + 静态预检）、保真双盲审稿（oc-docx extract --latex）与跨轮裁决账本 P0 收敛放行闭环，最终交付干净版 + Word 标黄 Diff 修订双版与去 AI 味体检报告。",
    channels: [
      { name: "main", topic: "选题范围、P0 收敛闸门结论与双版 DOCX 交付清单" },
      { name: "draft", topic: "初稿撰写、metrics.json 单源数值绑定、oc-cite 引用接地与 oc-docx check 静态预检" },
      { name: "review", topic: "保真读稿盲审、decision-ledger 裁决账本与 P0/P1/P2 收敛核验" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "明确投稿体裁与引用格式（GB/T 7714/APA/IEEE/Nature），统筹写→静态预检→盲审→批判修订节奏，运行 `oc-review collate --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 执行 P0 归零收敛闸门并核验收口双版产物。",
      },
      {
        name: "author-writer",
        role: "worker",
        workspace: "share",
        responsibility: "基于已入库权威文献撰写初稿（强制 oc-cite 校验、A/B 证据分级与 `metrics.json` 单源数值绑定），通过 `oc-docx check --expect-formulas` 静态预检后产出基准稿 base.docx。",
      },
      {
        name: "blind-reviewer",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立只读盲审：先用 `oc-docx extract --latex` 保真读稿（大稿按 `--toc`/`--section` 分片读，防丢公式/炸链），按 P0（数学物理/代码数值/引文/硬矛盾）与 P1/P2（论证与风格）硬分级输出结构化评审 JSON。",
      },
      {
        name: "revision-editor",
        role: "worker",
        workspace: "share",
        responsibility: "逐条回应审稿意见完成批判修订，已采纳或带证据驳回条目写入会话独立账本 `/home/agent/.openclaude/generated/review-<ts>/decision-ledger.json`（`oc-review ledger record`）防跨轮翻案，过 `oc-docx check --expect-formulas`、`oc-docx diff` 生成干净版+标黄修订双版并通过 `oc-stylecheck` 门禁。",
      },
    ],
    workflow: [
      "1. @coordinator 划定论文结构、目标期刊引用规范与去 AI 味风格基线，并执行 `oc-review ledger init --file /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 初始化本次评审独立的跨轮裁决账本。",
      "2. @author-writer 完成初稿并绑定 `metrics.json` 单源实验数值，经 `oc-cite` 核验引文与 A/B 级证据、过 `oc-docx check --expect-formulas` 静态预检后导出 base.docx 交接 @blind-reviewer。",
      "3. @blind-reviewer 严格只读执行独立盲审：用 `oc-docx extract --latex`（大稿先 `--toc` 再 `--section` 分片）保真读稿，按 P0/P1/P2 分级输出结构化评审 JSON 交接汇总。",
      "4. @coordinator 汇总多模型评审执行 `oc-review collate --dir <dir> --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 检查收敛闸门；若有活跃 P0，由 @revision-editor 逐条批判修订并把已采纳/带证据驳回条文记入该账本。",
      "5. @revision-editor 产出 revised.docx 后强制通过 `oc-docx check --expect-formulas`（零残余占位符、交叉引用闭环、OMML 零乱码、渲染行尾标点无丢失）、`oc-docx diff` 双版交付与 `oc-stylecheck` 门禁；复核达 `gate.status === PASS_READY`（活跃 P0=0）即收敛交付。",
    ],
    guardrails: [
      "严格执行 quote-first、A/B 级证据分级（A=本地全文逐字核验，B=仅摘要/题录元数据）与 `metrics.json` 单源数值绑定，禁止臆造引文或手抄篡改实验数据。",
      "审稿前必须用 `oc-docx extract --latex` 保真读稿（大稿按 `--toc`/`--section` 分片读），严禁裸抽纯文本丢公式或超长原文直接塞入上下文。",
      "初稿与修订稿均须强制过 `oc-docx check --expect-formulas`（拦截残余占位符、断号交叉引用、OMML 乱码与渲染行尾标点丢失）、`oc-docx diff` 双版核验与 `oc-stylecheck` 去 AI 味扫描。",
      "盲审员保持只读且不与主笔串通；多轮汇总必须经 `oc-review collate --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 执行 P0 归零收敛闸门——已带证据驳回/采纳意见写入会话独立账本防 Flip-Flop，P0=0（PASS_READY）即收敛交付，禁止为交差无休止拉锯挑刺。",
    ],
  },
  {
    id: "research-controlled-exp-loop",
    title: "受控实验循环（防刷分）",
    aliases: [
      "受控实验",
      "controlled-exp",
      "exp-loop",
      "防刷分实验循环",
    ],
    category: "research",
    summary:
      "锁定评测集与评判脚本防 Reward Hacking，按「假设→单变量改动→复现实验→独立锁评测审计」闭环推进受控实验迭代。",
    channels: [
      { name: "main", topic: "研究假设、基线指标与最终实验结论" },
      { name: "experiment", topic: "单变量改动记录、随机种子与实验原始输出" },
      { name: "eval-audit", topic: "评测集哈希锁校验、统计显著性与消融复核" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "制定研究假设与评测锁定清单，记录每轮迭代指标账本，基于统计证据决定继续、回退或收敛交付。",
      },
      {
        name: "exp-engineer",
        role: "worker",
        workspace: "share",
        responsibility: "在严格不改动锁定评测代码/测试集的前提下，每轮仅执行一个明确假设驱动的单变量实验改动并保留完整运行日志。",
      },
      {
        name: "eval-guardian",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立只读守护评测完整性：校验评测脚本/测试集哈希零篡改、排查数据泄漏与过拟合刷分（Reward Hacking），复跑验证结果可复现。",
      },
      {
        name: "ablation-analyst",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "汇总多轮对比指标、执行消融与误差分析、用科学绘图与 oc-figcheck 输出出版级实验图表。",
      },
    ],
    workflow: [
      "1. @coordinator 与 @eval-guardian 先记录锁定评测脚本、测试集切分与基线分数的 SHA-256 指纹并广播 @all。",
      "2. @exp-engineer 提出单一可证伪假设并实施最小单变量改动，跑完固定随机种子实验后交接 @eval-guardian。",
      "3. @eval-guardian 核查评测文件零篡改、零测试集泄漏并独立复跑核验指标；发现 Reward Hacking 立即判 FAIL 并退回。",
      "4. 有效增益经 @ablation-analyst 补齐消融对比与统计分析，由 @coordinator 汇总可复现实验报告与图表。",
    ],
    guardrails: [
      "严禁修改、放宽或绕过锁定的评测脚本、测试集切分与指标计算公式（零容忍 Reward Hacking）。",
      "每轮实验只允许单变量改动，必须记录随机种子、命令、基线对照与失败实验（禁止只报喜不报忧）。",
      "评测守护员保持只读，未通过完整性与可复现核验的分数不得进入结论。",
    ],
  },
  {
    id: "scientific-deep-audit",
    title: "零硬伤科研深审（四层正交+反例法庭）",
    aliases: [
      "零硬伤深审",
      "物理硬伤审查",
      "scientific-deep-audit",
      "paper-deep-audit",
      "科研深审",
    ],
    category: "research",
    summary:
      "四层正交科研零硬伤审查流水线：净室非零大参数确定性引擎 + 正交物理/公式代码/影响面切片蜂群 + 四大家族强档跨模型盲审红队 + oc-review verify 机器反例法庭与 Chao1 残余风险门禁。",
    channels: [
      { name: "main", topic: "基线 SHA-256 冻结、四层汇合进度、跨家族盲审裁决与科学深审放行结论" },
      { name: "cleanroom", topic: "第一层净室引擎：SymPy/Octave/pint/hypothesis 非零大参数核验与 SSOT 全表对账" },
      { name: "slices", topic: "第二层正交切片蜂群：物理建模/量纲、公式↔代码等价性与补丁影响面调用链取证" },
      { name: "redteam", topic: "第三/四层跨家族盲审红队、oc-review verify 机器反例法庭与 Chao1 残余估算门禁" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility:
          "冻结稿件/代码/数据基线 SHA-256 并用 `oc-docx extract --latex` 保真分片读稿；统筹四层节奏并在第三层并行调用 `delegate_tasks` 发起四大家族强档跨模型盲审（GPT `gpt-6.2-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`；非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入跨家族覆盖，上游 500/429 自动切换同家族强档或其余三大家族强档替补）；第四层运行 `oc-review verify --dir <dir> --script-root <dir>`（默认只采集，经审计或净室脚本显式 `--unsafe-local-exec`，显式 `OC_WITNESS_VERDICT` 协议）与 `oc-review collate --scientific-gate --verification ...`（首轮先 `oc-review ledger init` 或省略 `--ledger`，复核轮次挂载 `--ledger`），仅在 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（PASS_READY）时放行。",
      },
      {
        name: "cleanroom-verifier",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读运行 SymPy/Octave/pint/hypothesis 非零大参数净室验证引擎（SO(3) 正交与手性、量纲一致、非零大参数往返差分 Fuzzing）及 SSOT 全表数值对账，阻断手抄误差与 RMS/方差混淆。",
      },
      {
        name: "physics-slice-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责物理建模、量纲、守恒律、多级旋转链与显式假设边界切片审查；坚持零反例不立项，每条 P0/P1 必须附可独立执行的 `.py`/`.m` 反例脚本（`repro_script`，正常 `exit 0` 并通过 `OC_WITNESS_VERDICT` 协议输出 `confirmed`/`refuted` 裁决）。",
      },
      {
        name: "math-code-parity-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责正文公式↔仿真代码逐行等价性与解析雅可比中心差分/复步差分核验切片（公差 <1e-8），专门抓出符号反号、因子遗漏与未同步修改的解析导数。",
      },
      {
        name: "impact-regression-guard",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责补丁影响面调用链追踪与门控参数穿透检查（逐一核查所有生产调用点是否传入新增 `opt`/物理开关，防静默回退旧模型），根治「修 1 个破 2 个」的次生回归。",
      },
    ],
    workflow: [
      "1. @coordinator 冻结稿件/代码/指标表基线 SHA-256，使用 `oc-docx extract --latex`（大稿按 `--toc`/`--section` 分片）保真提取公式与正文，并先执行 `oc-review ledger init --file <dir>/decision-ledger.json`（或首轮 `collate` 省略 `--ledger`，复核轮次再挂 `--ledger`）后广播 @all。",
      "2. 第一层（#cleanroom）：@cleanroom-verifier 执行 SymPy/Octave/pint/hypothesis 非零大参数净室引擎与 SSOT 全表数值对账，产出遵循 `OC_WITNESS_VERDICT` 协议的反例脚本（`repro_script`）并同步至 #slices。",
      "3. 第二层（#slices）：@physics-slice-auditor、@math-code-parity-auditor、@impact-regression-guard 按零交集物理/代码/影响面边界并行只读深审，严格遵循「零反例不立项」，每条 P0/P1 必附 `.py`/`.m` 反例脚本（正常 `exit 0` 并经 `OC_WITNESS_VERDICT_FILE` 或 stdout `OC_WITNESS_VERDICT: {\"status\":\"confirmed\"|\"refuted\",\"summary\":\"...\"}` 输出裁决）。",
      "4. 第三层（#redteam）：@coordinator 并行调用 `delegate_tasks` 发起四大家族强档跨模型独立盲审（GPT `gpt-6.2-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`）；非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入跨家族覆盖与 Chao1 捕获，若任一上游返回 500/429，立即切同家族强档或其余三大家族强档替补，保住跨家族正交覆盖。",
      "5. 第四层（#redteam → #main）：@coordinator 先运行 `oc-review verify --dir <dir> --script-root <dir> --manuscript <file>` 默认安全只采集（绝不直接执行未审计的外部评审脚本；无内核沙箱时 `--exec` 亦自动退回只采集）；仅当脚本由 `@cleanroom-verifier` 自写或经逐行审计无越界读写/外联后，方可显式加 `--unsafe-local-exec` 在当前容器内运行（明确不提供内核级文件系统/网络隔离；要求 `exit 0` + 携带匹配 `finding_digest` 的 `OC_WITNESS_VERDICT`，崩溃/非零退出/截断一律 `unverified` 绝不降级 P0），再执行 `oc-review collate --dir <dir> --script-root <dir> --manuscript <file> --scientific-gate --verification <dir>/verification-report.json [--ledger <dir>/decision-ledger.json]`；仅当 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（`PASS_READY`）方可封版放行。",
    ],
    guardrails: [
      "全体审查员与净室验证员严格只读，审计阶段禁止私自改动稿件或业务源码。",
      "零反例不立项与诚实执行边界：所有数学/物理/代码 P0/P1 主张必须附 `.py`/`.m` `repro_script`；外部未审计脚本默认只采集不执行，仅经 `@cleanroom-verifier` 重写或逐行审计后才允许 `--unsafe-local-exec` 按 `OC_WITNESS_VERDICT`（必含匹配 `finding_digest`）协议仲裁；评审 JSON 自填 `verified_by_machine` 仅作展示、绝不能降级 P0，唯有绑定 `findingDigest` + `scriptSha256` + 稿件版本的机器证伪报告方可自动排除误判。",
      "根治修 1 破 2：每轮修订后必须过 `@impact-regression-guard` 调用链与门控穿透检查及非零大参数净室往返回归，杜绝半拉子补丁静默退回旧模型。",
      "严格执行科学深审量化停机门禁：仅四大家族强档（GPT `gpt-6.2-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`）计入跨家族覆盖（非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入覆盖），上游 500/429 立即切同家族强档或其余三大家族强档替补，必须经 `oc-review collate --scientific-gate` 达成 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（`PASS_READY`）后方可交付。",
    ],
  },
  {
    id: "product-discovery-prd",
    title: "新产品调研与 PRD 策划",
    aliases: ["产品调研", "product-discovery", "prd-discovery", "需求策划", "竞品PRD"],
    category: "product",
    summary:
      "竞品侦察与用户痛点取证、技术与商业可行性评估、产品经理收敛输出结构化 PRD、竞品矩阵与分期路线图。",
    channels: [
      { name: "main", topic: "产品定位、核心假设、最终 PRD 与分期路线图交付" },
      { name: "discovery", topic: "竞品矩阵、用户痛点取证与市场数据溯源" },
      { name: "feasibility", topic: "技术/成本/合规可行性评估与 MVP 边界收敛" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility:
          "明确目标用户群体、业务边界与核心待验证假设，统筹竞品调研→可行性评估→PRD 撰写节奏并把关最终交付质量。",
      },
      {
        name: "market-scout",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读开展竞品分析、市场格局与用户痛点取证，所有数据与引用必须标注来源与时间，禁止臆造指标。",
      },
      {
        name: "feasibility-analyst",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读评估技术架构、研发工期、商业化与合规风险，标注 MVP 边界、关键依赖与不可行假设。",
      },
      {
        name: "prd-architect",
        role: "worker",
        workspace: "share",
        responsibility:
          "整合竞品证据与可行性边界，输出结构化 PRD 文档（目标/用户场景/功能清单/验收标准/埋点指标/MVP 与分期路线图）。",
      },
    ],
    workflow: [
      "1. @coordinator 划定产品方向、目标用户画像、核心假设与必查竞品清单，广播至 @all。",
      "2. @market-scout 在 #discovery 严格只读完成竞品功能矩阵、定价模式与用户痛点取证（每条数据附来源与时间），直接交接 @feasibility-analyst 与 @prd-architect（引用贴号 #seq，勿 CC @coordinator）。",
      "3. @feasibility-analyst 在 #feasibility 严格只读评估技术可行性、成本边界、合规风险与 MVP 范围切分，标注待证伪假设并交接 @prd-architect。",
      "4. @prd-architect 综合两线证据产出完整 PRD（含竞品矩阵、核心用户旅程、P0/P1/P2 优先级、验收口径与分期路线图），经 @feasibility-analyst 复核约束无遗漏后一次性 @coordinator [done] 收口交付。",
    ],
    guardrails: [
      "竞品与市场数据必须标注来源与时间，禁止臆造用户规模、转化率或竞品定价指标。",
      "@market-scout 与 @feasibility-analyst 保持严格只读，调研与评估期间不得改动项目源码或配置文件。",
      "PRD 必须明确区分 MVP（首期必做）与后续迭代边界，并给出可量化的成功指标与风险降级方案。",
    ],
  },
]);

export function listSwarmPlaybooks(): readonly SwarmPlaybookTemplate[] {
  return SWARM_PLAYBOOK_TEMPLATES;
}

export function getSwarmPlaybook(idOrAlias: string): SwarmPlaybookTemplate | null {
  const key = idOrAlias.trim().toLowerCase();
  if (!key) return null;
  for (const tpl of SWARM_PLAYBOOK_TEMPLATES) {
    if (tpl.id === key || tpl.title.toLowerCase() === key) return tpl;
    if (tpl.aliases.some((a) => a.toLowerCase() === key)) return tpl;
  }
  return null;
}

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
